local cjson = require "cjson"
local class = require "middleclass"
local plugin = require "bunkerweb.plugin"
local utils = require "bunkerweb.utils"

local errorpages = class("errorpages", plugin)

local ngx = ngx
local ERR = ngx.ERR
local date = os.date
local decode = cjson.decode
local floor = math.floor
local get_variable = utils.get_variable
local open = io.open
local subsystem = ngx.config.subsystem
local tostring = tostring

-- Écrit par l'interface web, distribué aux instances par le scheduler (voir jobs/errorpages-sync.py)
local RULES_FILE = "/var/cache/bunkerweb/errorpages/rules.json"
-- « Tous les sites » ou « toutes les erreurs »
local ANY = "*"

-- Un visiteur en attente occupe une connexion NGINX. Au-delà du quart des connexions du worker (voir init),
-- les suivants sont coupés tout de suite pour que les sites restent disponibles.
local max_waiting = 0
local waiting = 0

-- Seules ces variables sont remplacées dans le HTML : pas de moteur de template, donc aucun code
-- ne peut être exécuté par BunkerWeb depuis une page.
local VARIABLES = {
	code = true,
	titre = true,
	message = true,
	site = true,
	ip = true,
	id_requete = true,
	date = true,
}

local HTML_ENTITIES = {
	["&"] = "&amp;",
	["<"] = "&lt;",
	[">"] = "&gt;",
	['"'] = "&quot;",
	["'"] = "&#39;",
}

-- La page ne peut charger que du style, des images, des polices et des médias...
local CSP = "default-src 'none'; style-src 'self' 'unsafe-inline' https:; img-src 'self' data: https:; "
	.. "font-src 'self' data: https:; media-src 'self' data: https:; form-action 'self'; "
	.. "base-uri 'none'; frame-ancestors 'none'"
-- ... sauf si l'option « Autoriser le JavaScript » est cochée
local CSP_SCRIPTS = CSP .. "; script-src 'self' 'unsafe-inline' https:; connect-src 'self' https:"

-- La redirection part de la page et non d'un code HTTP 302, qui effacerait le code d'erreur : Bad Behavior ne
-- bannirait plus les robots qui les accumulent, et les scripts du site prendraient un échec pour un succès.
local REDIRECT_HTML = [[<!doctype html>
<html lang="fr">
  <head>
    <meta charset="utf-8" />
    <meta name="robots" content="noindex" />
    <meta http-equiv="refresh" content="0;url=%s" />
    <title>Redirection</title>
  </head>
  <body><a href="%s">Continuer</a></body>
</html>
]]

-- Remplis une fois par init(), avant le démarrage des workers
local rules = {} -- rules[site][code] = règle
local texts = {} -- texts[code] = { titre = "...", message = "..." }

local function escape(value)
	return (tostring(value or ""):gsub("[&<>\"']", HTML_ENTITIES))
end

-- Chemin seul, sans paramètres ni « / » final, pour comparer deux adresses
local function clean_path(uri)
	return (uri:match("^[^?#]*"):gsub("/+$", ""))
end

-- Découpe le HTML en morceaux : du texte, ou { "nom" } à l'emplacement d'une variable
local function compile(html)
	local parts = {}
	local position = 1
	while true do
		local first, last, name = html:find("{{%s*([%a_]+)%s*}}", position)
		if not first then
			break
		end
		if VARIABLES[name] then
			parts[#parts + 1] = html:sub(position, first - 1)
			parts[#parts + 1] = { name }
		else
			parts[#parts + 1] = html:sub(position, last)
		end
		position = last + 1
	end
	parts[#parts + 1] = html:sub(position)
	return parts
end

-- Fait une seule fois, au chargement, ce qui n'a pas besoin de l'être à chaque erreur
local function prepare(rule)
	if rule.action == "page" then
		rule.parts = compile(rule.html)
	elseif rule.action == "redirect" then
		local host, rest = rule.url:match("^%a+://([^/?#]+)(.*)$")
		rule.host = host and host:gsub(":%d+$", ""):lower()
		rule.path = clean_path(rest or rule.url)
		rule.body = REDIRECT_HTML:format(escape(rule.url), escape(rule.url))
	end
	rule.html = nil
	return rule
end

local function find_site_rule(site, code)
	local site_rules = rules[site]
	return site_rules and (site_rules[code] or site_rules[ANY])
end

-- Du plus précis au plus général : le site avant « tous les sites », puis le code avant « toutes les erreurs »
local function find_rule(site, code)
	return find_site_rule(site, code) or find_site_rule(ANY, code)
end

local function render(rule, code, ctx)
	local bw = ctx and ctx.bw or {}
	local text = texts[code] or {}
	local values = {
		code = code,
		titre = text.titre,
		message = text.message,
		site = ngx.var.host,
		ip = bw.remote_addr or ngx.var.remote_addr,
		id_requete = bw.request_id or ngx.var.request_id,
		date = date("!%d/%m/%Y %H:%M:%S UTC"),
	}
	local output = {}
	for i, part in ipairs(rule.parts) do
		output[i] = type(part) == "table" and escape(values[part[1]]) or part
	end
	return output
end

-- body : une chaîne, ou une liste de chaînes que NGINX envoie à la suite
local function send(body, csp)
	local header = ngx.header
	header["Server"] = nil
	header["Content-Type"] = "text/html; charset=utf-8"
	header["Cache-Control"] = "no-cache, no-store, must-revalidate"
	header["Content-Security-Policy"] = csp
	header["X-Content-Type-Options"] = "nosniff"
	header["Referrer-Policy"] = "no-referrer"
	if ngx.var.scheme == "https" then
		header["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains; preload"
	end
	ngx.print(body)
end

-- Réponses possibles. Renvoyer false laisse BunkerWeb afficher sa propre page.
local actions = {}

function actions.page(rule, code, instance)
	local ok, body = pcall(render, rule, code, instance.ctx)
	if not ok then
		instance.logger:log(ERR, "can't render custom error page : " .. tostring(body))
		return false
	end
	send(body, rule.scripts and CSP_SCRIPTS or CSP)
	return true
end

function actions.redirect(rule)
	-- La destination est elle-même en erreur : rediriger encore tournerait en boucle
	if
		(rule.host == nil or rule.host == ngx.var.host)
		and rule.path == clean_path(ngx.var.request_uri or "")
	then
		return false
	end
	send(rule.body, CSP)
	return true
end

function actions.hang(rule)
	-- Site protégé par mot de passe : sans réponse, le navigateur ne demanderait jamais les identifiants
	if ngx.header["WWW-Authenticate"] then
		return false
	end
	if waiting < max_waiting then
		waiting = waiting + 1
		local deadline = ngx.now() + rule.delay
		-- Par petites attentes, pour ne pas retenir un ancien worker quand BunkerWeb se recharge
		while ngx.now() < deadline and not ngx.worker.exiting() do
			ngx.sleep(1)
		end
		waiting = waiting - 1
	end
	return ngx.exit(ngx.HTTP_CLOSE)
end

function errorpages:initialize(ctx)
	plugin.initialize(self, "errorpages", ctx)
end

function errorpages:init()
	if subsystem ~= "http" then
		return self:ret(true, "nothing to do for stream")
	end

	local file = open(RULES_FILE, "r")
	if not file then
		return self:ret(true, "no custom error page")
	end
	local content = file:read("*a")
	file:close()

	local ok, data = pcall(decode, content)
	if not ok or type(data) ~= "table" or type(data.rules) ~= "table" then
		return self:ret(false, "can't read " .. RULES_FILE .. ", keeping BunkerWeb error pages")
	end

	max_waiting = floor((tonumber((get_variable("WORKER_CONNECTIONS", false))) or 1024) / 4)

	local count = 0
	texts = data.errors or {}
	for _, rule in ipairs(data.rules) do
		if rule.enabled and actions[rule.action] then
			prepare(rule)
			for _, site in ipairs(rule.sites) do
				rules[site] = rules[site] or {}
				for _, code in ipairs(rule.codes) do
					rules[site][code] = rule
				end
			end
			count = count + 1
		end
	end

	-- Toutes les pages d'erreur de BunkerWeb passent par cette méthode du plugin core « errors ».
	-- Sans règle pour le site et le code demandés, l'originale est appelée telle quelle.
	local errors = require "errors.errors"
	local default_render = errors.render_template
	errors.render_template = function(instance, code)
		local rule = find_rule(ngx.var.server_name, code)
		if not rule or actions[rule.action](rule, code, instance) == false then
			return default_render(instance, code)
		end
	end

	return self:ret(true, "loaded " .. tostring(count) .. " custom error rule(s)")
end

return errorpages
