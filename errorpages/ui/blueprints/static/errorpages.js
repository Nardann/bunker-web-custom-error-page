(() => {
  "use strict";

  const ANY = "*";
  const DEFAULT_SERVER = "_";
  const $ = (id) => document.getElementById(`ep-${id}`);

  const root = document.getElementById("errorpages");
  const readonly = root.dataset.readonly === "yes";
  const { errors, sites, starter, ...data } = JSON.parse(
    $("data").textContent,
  );
  const codes = Object.keys(errors);
  let rules = data.rules;
  let current = null; // Règle ouverte dans l'éditeur, sans id tant qu'elle n'est pas enregistrée
  let dirty = false;

  // ---------------------------------------------------------------- Outils

  const element = (tag, className = "", text = "") => {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
  };

  const siteLabel = (id) => {
    if (id === DEFAULT_SERVER) return "Serveur par défaut";
    const site = sites.find((candidate) => candidate.id === id);
    if (!site) return `${id} (site supprimé)`;
    return site.draft ? `${id} (brouillon)` : id;
  };

  const toast = (message) => {
    $("toast").querySelector(".toast-body").textContent = message;
    bootstrap.Toast.getOrCreateInstance($("toast"), { delay: 6000 }).show();
  };

  const post = async (action, body) => {
    let response;
    try {
      response = await fetch(`${root.dataset.url}/${action}`, {
        method: "POST",
        headers: { "X-CSRFToken": root.dataset.csrf },
        body,
      });
    } catch {
      throw new Error(
        "L'interface web ne répond pas. Vérifiez votre connexion, puis réessayez.",
      );
    }
    const result = await response.json().catch(() => null);
    if (!result) {
      throw new Error(
        `Réponse inattendue de l'interface web (HTTP ${response.status}). Votre session a peut-être expiré : ` +
          "copiez votre HTML si besoin, puis rechargez la page.",
      );
    }
    if (result.status !== "ok") throw new Error(result.message);
    rules = result.rules;
    return result;
  };

  const saveRule = (rule) => {
    const body = new FormData();
    body.append(
      "rule",
      new Blob([JSON.stringify(rule)], { type: "application/json" }),
      "rule.json",
    );
    return post("save", body);
  };

  // ----------------------------------------------------------------- Liste

  const badges = (values, all, label) => {
    const cell = element("td");
    if (values.includes(ANY)) {
      cell.append(all);
      return cell;
    }
    for (const value of values)
      cell.append(element("span", "badge bg-label-primary me-1 mb-1", label(value)));
    return cell;
  };

  const responseLabel = (rule) => {
    if (rule.action === "redirect") return `Redirection vers ${rule.url}`;
    if (rule.action === "page") return "Votre page HTML";
    return rule.delay
      ? `Chargement dans le vide (${rule.delay} s)`
      : "Connexion coupée";
  };

  const ruleRow = (rule) => {
    const row = element("tr");

    const name = element("td");
    const open = element("button", "btn btn-link p-0 text-start text-break", rule.name);
    open.type = "button";
    open.addEventListener("click", () => openEditor(rule));
    name.append(open);

    const updated = new Date(rule.updated_at).toLocaleString("fr-FR", {
      dateStyle: "medium",
      timeStyle: "short",
    });

    const enabled = element("td");
    const toggle = element("div", "form-check form-switch mb-0");
    const input = element("input", "form-check-input");
    input.type = "checkbox";
    input.setAttribute("role", "switch");
    input.setAttribute("aria-label", `Activer la règle ${rule.name}`);
    input.checked = rule.enabled;
    input.disabled = readonly;
    input.addEventListener("change", async () => {
      input.disabled = true;
      try {
        await post(
          "toggle",
          new URLSearchParams({
            id: rule.id,
            enabled: input.checked ? "yes" : "no",
          }),
        );
        toast(
          input.checked
            ? `« ${rule.name} » sera appliquée dans moins d'une minute.`
            : `« ${rule.name} » ne sera plus appliquée dans moins d'une minute.`,
        );
      } catch (error) {
        toast(error.message);
      }
      showList();
    });
    toggle.append(input);
    enabled.append(toggle);

    const actions = element("td", "text-end");
    const edit = element(
      "button",
      "btn btn-sm btn-outline-primary",
      readonly ? "Voir" : "Modifier",
    );
    edit.type = "button";
    edit.setAttribute("aria-label", `${edit.textContent} la règle ${rule.name}`);
    edit.addEventListener("click", () => openEditor(rule));
    actions.append(edit);

    row.append(
      name,
      badges(rule.codes, "Toutes", (code) => code),
      badges(rule.sites, "Tous les sites", siteLabel),
      element("td", "text-break", responseLabel(rule)),
      element("td", "text-nowrap", updated),
      enabled,
      actions,
    );
    return row;
  };

  const showList = () => {
    current = null;
    dirty = false;
    $("table").tBodies[0].replaceChildren(...rules.map(ruleRow));
    $("empty").classList.toggle("d-none", rules.length > 0);
    $("table-wrapper").classList.toggle("d-none", rules.length === 0);
    $("priority").classList.toggle("d-none", rules.length < 2);
    $("form").classList.add("d-none");
    $("list").classList.remove("d-none");
  };

  // --------------------------------------------------------------- Éditeur

  const editor = ace.edit($("editor"));
  editor.session.setUseWorker(false);
  editor.session.setMode("ace/mode/html");
  editor.setOptions({
    fontSize: "14px",
    showPrintMargin: false,
    tabSize: 2,
    useSoftTabs: true,
    wrap: true,
    readOnly: readonly,
  });
  editor.textInput.getElement().setAttribute("aria-label", "HTML de la page");

  const applyTheme = () =>
    editor.setTheme(
      document.documentElement.classList.contains("dark")
        ? "ace/theme/cloud9_night"
        : "ace/theme/cloud9_day",
    );
  applyTheme();
  new MutationObserver(applyTheme).observe(document.documentElement, {
    attributeFilter: ["class"],
  });

  const checkbox = (group, value, label) => {
    const wrapper = element("div", "form-check");
    const input = element("input", "form-check-input");
    input.type = "checkbox";
    input.id = `ep-${group}-${value}`;
    input.value = value;
    const text = element("label", "form-check-label text-break", label);
    text.htmlFor = input.id;
    wrapper.append(input, text);
    return wrapper;
  };

  const checkedValues = (group) => {
    if ($(`${group}-all`).checked) return [ANY];
    return [...$(`${group}-list`).querySelectorAll("input:checked")].map(
      (input) => input.value,
    );
  };

  const setChoices = (group, values) => {
    const all = values.includes(ANY);
    $(`${group}-all`).checked = all;
    $(`${group}-some`).checked = !all;
    for (const input of $(`${group}-list`).querySelectorAll("input"))
      input.checked = values.includes(input.value);
  };

  const checkedAction = () =>
    document.querySelector("[name=ep-action]:checked").value;

  const formRule = () => ({
    id: current.id,
    updated_at: current.updated_at,
    name: $("name").value,
    enabled: $("enabled").checked,
    codes: checkedValues("codes"),
    sites: checkedValues("sites"),
    action: checkedAction(),
    delay: $("delay").valueAsNumber,
    url: $("url").value,
    scripts: $("scripts").checked,
    html: editor.getValue(),
  });

  const showError = (message) => {
    $("error").textContent = message;
    $("error").classList.toggle("d-none", !message);
  };

  // N'affiche que les réglages utiles aux choix en cours, et les codes disponibles pour l'aperçu
  const refreshChoices = () => {
    $("codes-list").classList.toggle("d-none", $("codes-all").checked);
    $("sites-choice").classList.toggle("d-none", $("sites-all").checked);
    for (const section of document.querySelectorAll("[data-ep-action]"))
      section.classList.toggle(
        "d-none",
        section.dataset.epAction !== checkedAction(),
      );
    editor.resize();

    const chosen = checkedValues("codes");
    const available = chosen.includes(ANY) || !chosen.length ? codes : chosen;
    const select = $("preview-code");
    const selected = available.includes(select.value)
      ? select.value
      : available.includes("404")
        ? "404"
        : available[0];
    select.replaceChildren(
      ...available.map((code) => new Option(code, code, false, code === selected)),
    );
  };

  const escapeHtml = (value) =>
    value.replace(
      /[&<>"']/g,
      (char) =>
        ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char],
    );

  // Mêmes règles de remplacement que errorpages.lua, avec des valeurs d'exemple
  const refreshPreview = () => {
    const code = $("preview-code").value;
    const site = checkedValues("sites").find(
      (id) => id !== ANY && id !== DEFAULT_SERVER,
    );
    const values = new Map(
      Object.entries({
        code,
        titre: errors[code].titre,
        message: errors[code].message,
        site: site || sites[0]?.id || "www.example.com",
        ip: "203.0.113.42",
        id_requete: "5d41402abc4b2a76b9719d911017c592",
        date: `${new Date().toLocaleString("fr-FR", { timeZone: "UTC" })} UTC`,
      }),
    );
    $("preview").srcdoc = editor
      .getValue()
      .replace(/\{\{\s*([A-Za-z_]+)\s*\}\}/g, (match, name) =>
        values.has(name) ? escapeHtml(values.get(name)) : match,
      );
  };

  let previewTimer;
  const changed = () => {
    dirty = true;
    clearTimeout(previewTimer);
    previewTimer = setTimeout(refreshPreview, 300);
  };

  const openEditor = (rule) => {
    current = rule;
    $("name").value = rule.name;
    $("enabled").checked = rule.enabled;
    $(`action-${rule.action}`).checked = true;
    $("delay").value = rule.delay;
    $("url").value = rule.url;
    $("scripts").checked = rule.scripts;
    $("delete").classList.toggle("d-none", !rule.id);
    showError("");

    // Un site supprimé depuis reste proposé tant que la règle le vise, pour pouvoir le décocher
    const ids = new Set(sites.map((site) => site.id));
    if (data.default_server) ids.add(DEFAULT_SERVER);
    for (const id of rule.sites) if (id !== ANY) ids.add(id);
    $("sites-list").replaceChildren(
      ...[...ids].map((id) =>
        checkbox(
          "site",
          id,
          id === DEFAULT_SERVER
            ? "Serveur par défaut (domaine inconnu ou accès par l'adresse IP)"
            : siteLabel(id),
        ),
      ),
    );
    $("sites-filter").classList.toggle("d-none", ids.size <= 8);
    $("sites-filter").value = "";

    setChoices("codes", rule.codes);
    setChoices("sites", rule.sites);

    $("list").classList.add("d-none");
    $("form").classList.remove("d-none");
    refreshChoices();
    editor.setValue(rule.html, -1);
    editor.session.getUndoManager().reset();
    refreshPreview();
    dirty = false;
    window.scrollTo(0, 0);
    if (!rule.id) $("name").focus();
  };

  const newRule = () => {
    // « Partout » par défaut, sauf si une règle active occupe déjà cette place
    const taken = rules.some(
      (rule) =>
        rule.enabled && rule.codes.includes(ANY) && rule.sites.includes(ANY),
    );
    openEditor({
      name: "",
      enabled: true,
      codes: taken ? [] : [ANY],
      sites: [ANY],
      action: "page",
      delay: data.default_delay,
      url: "",
      scripts: false,
      html: starter,
    });
  };

  const save = async () => {
    if (readonly || $("save").disabled) return;
    $("save").disabled = true;
    showError("");
    const sent = formRule();
    try {
      const { rule } = await saveRule(sent);
      // Des modifications faites pendant l'envoi restent à enregistrer
      dirty = JSON.stringify(formRule()) !== JSON.stringify(sent);
      current = rule;
      if (!dirty) {
        // Le serveur retire les espaces inutiles et encode les accents de l'adresse
        $("name").value = rule.name;
        $("url").value = rule.url || sent.url;
      }
      $("delete").classList.remove("d-none");
      toast(
        rule.enabled
          ? "Règle enregistrée. Elle sera appliquée dans moins d'une minute."
          : "Règle enregistrée, mais inactive : elle n'est appliquée sur aucun site.",
      );
    } catch (error) {
      showError(error.message);
      $("error").scrollIntoView({ block: "center" });
    }
    $("save").disabled = false;
  };

  $("codes-list").append(
    ...codes.map((code) => checkbox("code", code, `${code} ${errors[code].titre}`)),
  );

  editor.session.on("change", changed);
  $("form").addEventListener("input", (event) => {
    // Ni le filtre, ni l'aperçu, ni la zone de saisie d'Ace ne modifient la règle par eux-mêmes
    if (
      event.target === $("sites-filter") ||
      event.target === $("preview-code") ||
      event.target === $("file") ||
      $("editor").contains(event.target)
    )
      return;
    refreshChoices();
    changed();
  });
  $("form").addEventListener("submit", (event) => {
    event.preventDefault();
    save();
  });
  $("preview-code").addEventListener("change", refreshPreview);

  $("sites-filter").addEventListener("input", (event) => {
    const search = event.target.value.trim().toLowerCase();
    for (const row of $("sites-list").children)
      row.classList.toggle(
        "d-none",
        !row.textContent.toLowerCase().includes(search),
      );
  });

  $("import").addEventListener("click", () => $("file").click());
  $("file").addEventListener("change", async (event) => {
    const [file] = event.target.files;
    if (file) editor.setValue(await file.text(), -1);
    event.target.value = "";
  });
  $("starter").addEventListener("click", () => editor.setValue(starter, -1));

  for (const button of document.querySelectorAll("[data-ep-variable]"))
    button.addEventListener("click", () => {
      editor.insert(`{{ ${button.dataset.epVariable} }}`);
      editor.focus();
    });

  for (const button of document.querySelectorAll("[data-ep-new]"))
    button.addEventListener("click", newRule);

  $("back").addEventListener("click", () => {
    if (
      !dirty ||
      confirm("Cette règle contient des modifications non enregistrées. Les abandonner ?")
    )
      showList();
  });

  $("delete").addEventListener("click", () => {
    $("delete-name").textContent = current.name;
    bootstrap.Modal.getOrCreateInstance($("delete-modal")).show();
  });
  $("delete-confirm").addEventListener("click", async () => {
    const { id, name } = current;
    bootstrap.Modal.getOrCreateInstance($("delete-modal")).hide();
    try {
      await post("delete", new URLSearchParams({ id }));
      showList();
      toast(`« ${name} » a été supprimée. Elle ne sera plus appliquée dans moins d'une minute.`);
    } catch (error) {
      showError(error.message);
    }
  });

  document.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === "s" && current) {
      event.preventDefault();
      save();
    }
  });
  window.addEventListener("beforeunload", (event) => {
    if (dirty) event.preventDefault();
  });

  showList();
})();
