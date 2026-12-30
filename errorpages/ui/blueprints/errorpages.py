from contextlib import contextmanager
from datetime import datetime, timezone
from fcntl import LOCK_EX, flock
from json import dumps, loads
from pathlib import Path
from re import IGNORECASE, compile as re_compile
from urllib.parse import urlsplit
from uuid import uuid4

from flask import Blueprint, jsonify, render_template, request
from flask_login import current_user, login_required
from werkzeug.urls import iri_to_uri

from common_utils import bytes_hash  # type: ignore
from app.dependencies import DB  # type: ignore
from app.utils import LOGGER, TMP_DIR  # type: ignore

HERE = Path(__file__).resolve().parent

errorpages = Blueprint(
    "errorpages",
    __name__,
    static_folder=str(HERE / "static"),
    static_url_path="/errorpages/static",
    template_folder=str(HERE / "templates"),
)

# Les règles sont stockées en base dans le cache du job, que le scheduler copie sur toutes les instances
JOB_NAME = "errorpages-sync"
FILE_NAME = "rules.json"

ANY = "*"  # « Tous les sites » ou « toutes les erreurs »
DEFAULT_SERVER = "_"  # Domaine inconnu ou accès direct par l'adresse IP
MAX_NAME_LENGTH = 100
MAX_HTML_BYTES = 2 * 1024 * 1024
MAX_URL_LENGTH = 2000
DEFAULT_DELAY = 30  # Secondes d'attente dans le vide
MAX_DELAY = 120

# BunkerWeb n'exécute pas le PHP, et ModSecurity coupe toute réponse qui en contient (<?xml reste permis)
PHP_RX = re_compile(r"<\?(?:=|php\b|\s)", IGNORECASE)
PRINTABLE_RX = re_compile(r"[!-~]+")
ID_RX = re_compile(r"[0-9a-f]{32}")

# Codes interceptés par BunkerWeb, avec les textes des variables {{ titre }} et {{ message }}
ERRORS = {
    "400": {"titre": "Requête incorrecte", "message": "Le serveur n'a pas compris la requête."},
    "401": {"titre": "Authentification requise", "message": "Vous devez vous identifier pour accéder à cette page."},
    "403": {"titre": "Accès refusé", "message": "Vous n'êtes pas autorisé à accéder à cette page."},
    "404": {"titre": "Page introuvable", "message": "La page demandée n'existe pas ou a été déplacée."},
    "405": {"titre": "Méthode non autorisée", "message": "Cette action n'est pas autorisée sur cette page."},
    "413": {"titre": "Envoi trop volumineux", "message": "Le fichier ou les données envoyés dépassent la taille autorisée."},
    "429": {"titre": "Trop de requêtes", "message": "Vous avez envoyé trop de requêtes. Réessayez dans quelques instants."},
    "500": {"titre": "Erreur interne", "message": "Le serveur a rencontré un problème inattendu."},
    "501": {"titre": "Fonction non disponible", "message": "Le serveur ne prend pas en charge cette fonctionnalité."},
    "502": {"titre": "Site injoignable", "message": "Le site ne répond pas correctement. Réessayez dans quelques instants."},
    "503": {"titre": "Service indisponible", "message": "Le site est momentanément indisponible. Réessayez dans quelques instants."},
    "504": {"titre": "Délai dépassé", "message": "Le site met trop de temps à répondre. Réessayez dans quelques instants."},
}

class RuleError(Exception):
    """Problème à expliquer à l'utilisateur."""


def load_rules() -> list:
    content = DB.get_job_cache_file(JOB_NAME, FILE_NAME)
    return loads(content)["rules"] if content else []


def store_rules(rules: list) -> None:
    content = dumps({"errors": ERRORS, "rules": rules}, ensure_ascii=False).encode("utf-8")
    err = DB.upsert_job_cache(None, FILE_NAME, content, job_name=JOB_NAME, checksum=bytes_hash(content))
    # Prévient le scheduler, qui relance le job, envoie les règles aux instances et les recharge
    err = err or DB.checked_changes(["plugins"], ["errorpages"], True)
    if err:
        LOGGER.error(f"Couldn't save the custom error rules: {err}")
        raise RuleError(f"L'enregistrement en base de données a échoué : {err}")


@contextmanager
def edit_rules():
    """Donne les règles à modifier, puis les enregistre. Un seul processus de l'interface web à la fois."""
    TMP_DIR.mkdir(parents=True, exist_ok=True)
    with TMP_DIR.joinpath("errorpages.lock").open("w") as lock:
        flock(lock, LOCK_EX)
        rules = load_rules()
        yield rules
        store_rules(rules)


def find_rule(rules: list, rule_id: str) -> dict:
    for rule in rules:
        if rule["id"] == rule_id:
            return rule
    raise RuleError("Cette règle n'existe plus. Rechargez la page.")


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def check_can_write() -> None:
    if DB.readonly:
        raise RuleError("La base de données est en lecture seule : aucune modification possible.")
    if "write" not in current_user.list_permissions:
        raise RuleError("Votre compte est en lecture seule : aucune modification possible.")


def parse_choices(value, allowed=None) -> list:
    """Liste de codes ou de sites, réduite à ["*"] si « tous » est choisi."""
    if not isinstance(value, list) or not all(isinstance(item, str) and item for item in value):
        raise RuleError("Requête invalide.")
    if ANY in value:
        return [ANY]
    if allowed is not None and not set(value) <= set(allowed):
        raise RuleError("Code d'erreur inconnu.")
    return sorted(set(value))


def parse_html(html: str) -> str:
    if not html.strip():
        raise RuleError("Le HTML est vide. Pour retrouver la page d'origine de BunkerWeb, supprimez ou désactivez cette règle.")
    if PHP_RX.search(html):
        raise RuleError("Le HTML contient du code PHP (<?php ... ?>). BunkerWeb ne l'exécute pas et bloquerait la page : retirez-le.")
    return html


def parse_delay(delay) -> int:
    if type(delay) is not int or not 0 <= delay <= MAX_DELAY:
        raise RuleError(f"Indiquez une durée entre 0 et {MAX_DELAY} secondes.")
    return delay


def parse_url(url) -> str:
    """Chemin sur le site visité (/accueil) ou adresse complète d'un autre site (https://...)."""
    try:
        url = url.strip()
        parts = urlsplit(url)
        # // et /\ sont compris par les navigateurs comme le début d'une adresse vers un autre site
        is_path = url.startswith("/") and not url.startswith(("//", "/\\"))
        is_full = parts.scheme in ("http", "https") and bool(parts.hostname)
        # Accents, espaces et domaines internationalisés sont encodés comme le fait le navigateur, ce qui permet
        # à errorpages.lua de reconnaître la destination et d'éviter les boucles
        url = iri_to_uri(url) if is_path or is_full else ""
    except (AttributeError, ValueError):
        url = ""
    if not PRINTABLE_RX.fullmatch(url) or len(url) > MAX_URL_LENGTH:
        raise RuleError("Indiquez une destination valide : un chemin comme /accueil, ou une adresse complète comme https://www.autre-site.fr/page.")
    return url


def parse_rule(data) -> dict:
    if not isinstance(data, dict) or not all(isinstance(data.get(key, ""), str) for key in ("id", "name", "action", "html")):
        raise RuleError("Requête invalide.")
    if data.get("id") and not ID_RX.fullmatch(data["id"]):
        raise RuleError("Requête invalide.")

    rule = {
        "id": data.get("id") or uuid4().hex,
        "name": data.get("name", "").strip(),
        "enabled": data.get("enabled") is True,
        "codes": parse_choices(data.get("codes"), ERRORS),
        "sites": parse_choices(data.get("sites")),
        "action": data.get("action"),
        # Conservé même si l'action n'est pas « page », pour ne pas perdre un HTML déjà écrit
        "html": data.get("html", ""),
        "scripts": data.get("scripts") is True,
        "delay": DEFAULT_DELAY,
        "url": "",
        "updated_at": now(),
    }

    if not rule["name"] or len(rule["name"]) > MAX_NAME_LENGTH:
        raise RuleError(f"Donnez à la règle un nom de {MAX_NAME_LENGTH} caractères au maximum.")
    if not rule["codes"]:
        raise RuleError("Choisissez au moins une erreur.")
    if not rule["sites"]:
        raise RuleError("Choisissez au moins un site.")
    if len(rule["html"].encode("utf-8")) > MAX_HTML_BYTES:
        raise RuleError(f"Le HTML dépasse {MAX_HTML_BYTES // 1024 // 1024} Mo. Allégez ou hébergez ailleurs les images intégrées.")

    if rule["action"] == "page":
        rule["html"] = parse_html(rule["html"])
    elif rule["action"] == "hang":
        rule["delay"] = parse_delay(data.get("delay"))
    elif rule["action"] == "redirect":
        rule["url"] = parse_url(data.get("url"))
    else:
        raise RuleError("Choisissez ce qui se passe pour le visiteur.")
    return rule


def check_conflict(rule: dict, rules: list) -> None:
    """Deux règles actives ne peuvent pas viser la même erreur sur le même site."""
    for other in rules:
        if not other["enabled"] or other["id"] == rule["id"]:
            continue
        codes = sorted(set(rule["codes"]) & set(other["codes"]))
        sites = sorted(set(rule["sites"]) & set(other["sites"]))
        if codes and sites:
            what = "toutes les erreurs" if codes == [ANY] else f"l'erreur {codes[0]}" if len(codes) == 1 else f"les erreurs {', '.join(codes)}"
            where = "tous les sites" if sites == [ANY] else ", ".join("le serveur par défaut" if site == DEFAULT_SERVER else site for site in sites)
            raise RuleError(f"La règle « {other['name']} » est déjà active pour {what} sur {where}. Désactivez-la ou changez les erreurs ou les sites de l'une des deux.")


@errorpages.errorhandler(RuleError)
def handle_rule_error(error):
    return jsonify({"status": "ko", "message": str(error)}), 400


@errorpages.route("/errorpages", methods=["GET"])
@login_required
def errorpages_page():
    services = sorted(DB.get_services(with_drafts=True), key=lambda service: service["id"])
    config = DB.get_config(global_only=True, methods=False, filtered_settings=("MULTISITE",))
    return render_template(
        "errorpages.html",
        errorpages_data={
            "rules": load_rules(),
            "errors": ERRORS,
            "sites": [{"id": service["id"], "draft": bool(service["is_draft"])} for service in services],
            # Hors multisite, le site unique répond aussi aux domaines inconnus
            "default_server": config.get("MULTISITE") == "yes",
            "default_delay": DEFAULT_DELAY,
            "starter": (HERE / "static" / "starter.html").read_text(encoding="utf-8"),
        },
        max_name_length=MAX_NAME_LENGTH,
        max_url_length=MAX_URL_LENGTH,
        max_delay=MAX_DELAY,
    )


@errorpages.route("/errorpages/save", methods=["POST"])
@login_required
def errorpages_save():
    check_can_write()
    # Envoyée comme un fichier : dans un champ de formulaire, le HTML serait pris pour une attaque XSS
    # par le ModSecurity qui protège l'interface web.
    upload = request.files.get("rule")
    try:
        data = loads(upload.read()) if upload else None
        rule = parse_rule(data)
        dumps(rule, ensure_ascii=False).encode("utf-8")  # Refuse les caractères Unicode mal formés
    except (ValueError, RecursionError):
        raise RuleError("Requête invalide.") from None

    with edit_rules() as rules:
        index = next((i for i, other in enumerate(rules) if other["id"] == rule["id"]), len(rules))
        if index < len(rules) and rules[index]["updated_at"] != data.get("updated_at"):
            raise RuleError(
                "Cette règle a été modifiée entre-temps, dans un autre onglet ou par quelqu'un d'autre. "
                "Copiez votre HTML, puis rechargez la page avant de recommencer."
            )
        if rule["enabled"]:
            check_conflict(rule, rules)
        rules[index : index + 1] = [rule]

    LOGGER.info(f"Custom error rule {rule['id']} saved by {current_user.get_id()}")
    return jsonify({"status": "ok", "rule": rule, "rules": rules})


@errorpages.route("/errorpages/toggle", methods=["POST"])
@login_required
def errorpages_toggle():
    check_can_write()

    with edit_rules() as rules:
        rule = find_rule(rules, request.form.get("id"))
        rule["enabled"] = request.form.get("enabled") == "yes"
        rule["updated_at"] = now()
        if rule["enabled"]:
            check_conflict(rule, rules)

    LOGGER.info(f"Custom error rule {rule['id']} {'enabled' if rule['enabled'] else 'disabled'} by {current_user.get_id()}")
    return jsonify({"status": "ok", "rules": rules})


@errorpages.route("/errorpages/delete", methods=["POST"])
@login_required
def errorpages_delete():
    check_can_write()

    with edit_rules() as rules:
        rule = find_rule(rules, request.form.get("id"))
        rules.remove(rule)

    LOGGER.info(f"Custom error rule {rule['id']} deleted by {current_user.get_id()}")
    return jsonify({"status": "ok", "rules": rules})
