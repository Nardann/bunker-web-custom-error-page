# Pages d'erreur personnalisées pour BunkerWeb

Ce plugin ajoute un onglet **Pages d'erreur** à l'interface web de [BunkerWeb](https://www.bunkerweb.io). Vous y choisissez ce que voit un visiteur quand une erreur survient (400, 401, 403, 404, 405, 413, 429, 500, 501, 502, 503 ou 504) :

- **votre page HTML**, écrite dans l'éditeur ou importée depuis un fichier, avec aperçu ;
- **un chargement dans le vide**, comme si le site ne répondait pas ;
- **une redirection** vers une autre page du site ou vers un autre site.

Chaque règle s'applique à toutes les erreurs ou à certaines, sur tous les sites ou sur ceux que vous cochez.

![Démonstration : une règle est créée pour l'erreur 404 d'un site, son HTML est modifié avec l'aperçu en direct, puis la page s'affiche sur le site. Les réponses « chargement dans le vide » et « redirection » sont ensuite montrées.](docs/demo.gif)

Testé avec BunkerWeb 1.6.20.

## Installation

Téléchargez `errorpages.zip` dans la [dernière release](https://github.com/Nardann/bunker-web-custom-page/releases/latest). Il n'y a rien à compiler.

### Depuis l'interface web

Ouvrez **Plugins**, ajoutez `errorpages.zip` et validez. L'onglet apparaît dans le menu, sous **Pages Supplémentaires** (*Extra Pages* en anglais).

> [!WARNING]
> - **Ne renommez pas le fichier.** BunkerWeb nomme le dossier du plugin d'après lui : avec `errorpages (1).zip`, par exemple, l'onglet s'affiche mais les règles ne s'appliquent pas.
> - **N'utilisez pas les archives « Source code » de la release** : elles ne s'installent pas depuis l'interface web.
> - **Supprimer le plugin efface vos règles**, et l'interface web l'exige avant d'installer une nouvelle version. Copiez d'abord votre HTML.

### Avec `EXTERNAL_PLUGIN_URLS`

Cette méthode met le plugin à jour en gardant vos règles. Choisissez-la dès la première installation : elle ne met pas à jour un plugin ajouté depuis l'interface web.

1. Déposez `errorpages.zip` dans le volume monté sur `/data` du scheduler (ou du conteneur tout-en-un), lisible par l'utilisateur 101.
2. Ajoutez ce réglage au même conteneur, puis relancez-le avec `docker compose up -d` :

   ```yaml
   EXTERNAL_PLUGIN_URLS: "file:///data/errorpages.zip"
   ```

Pour mettre à jour, remplacez l'archive et redémarrez le conteneur.

Si le dépôt est public, indiquez plutôt l'adresse de la release. Un redémarrage suffit alors pour installer la dernière version :

```yaml
EXTERNAL_PLUGIN_URLS: "https://github.com/Nardann/bunker-web-custom-page/releases/latest/download/errorpages.zip"
```

## Utilisation

Un changement est en ligne en moins d'une minute en général, le temps que BunkerWeb recharge sa configuration.

### Quelle règle s'applique ?

La plus précise : une règle réservée à certains sites passe avant une règle pour tous les sites, puis une règle réservée à certaines erreurs passe avant une règle pour toutes les erreurs. Sans règle, BunkerWeb affiche sa propre page.

**Serveur par défaut** désigne les visites qui ne correspondent à aucun de vos sites : domaine inconnu, ou accès par l'adresse IP.

### Votre page HTML

Ces variables sont remplacées quand la page s'affiche :

| Variable | Contenu |
| --- | --- |
| `{{ code }}` | Code de l'erreur, par exemple `404` |
| `{{ titre }}` | Titre de l'erreur, par exemple « Page introuvable » |
| `{{ message }}` | Phrase d'explication |
| `{{ site }}` | Nom de domaine visité |
| `{{ ip }}` | Adresse IP du visiteur |
| `{{ id_requete }}` | Identifiant de la requête, à retrouver dans les journaux et les rapports de BunkerWeb |
| `{{ date }}` | Date et heure de l'erreur (UTC) |

- Le JavaScript est bloqué, sauf si vous cochez **Autoriser le JavaScript dans cette page**.
- Intégrez votre logo au HTML (`data:`) ou hébergez-le ailleurs : un visiteur bloqué ne peut pas charger les fichiers de votre site.
- Le PHP est refusé : BunkerWeb ne l'exécute pas.
- Gardez une page légère. Elle est envoyée à chaque erreur, y compris aux robots qui en provoquent des milliers.

### Chargement dans le vide

La connexion reste ouverte sans réponse pendant la durée choisie (0 à 120 secondes), puis elle est coupée.

- Un quart au plus des connexions de chaque processus NGINX (`WORKER_CONNECTIONS`) sert à faire patienter des visiteurs. Au-delà, les suivants sont coupés tout de suite, pour que vos sites restent disponibles.
- Un site protégé par mot de passe continue de demander les identifiants.
- Si un CDN ou un autre proxy est placé devant BunkerWeb, le visiteur verra la page d'erreur de ce proxy.

### Redirection

- Le navigateur est redirigé depuis la page, et la réponse garde son vrai code d'erreur. Les robots qui accumulent les erreurs sont donc toujours bannis par Bad Behavior. En contrepartie, un programme qui n'est pas un navigateur, comme `curl`, ne suit pas la redirection.
- Si la destination est elle-même en erreur, BunkerWeb affiche sa propre page au lieu de rediriger en boucle. Évitez en revanche deux sites qui se redirigent l'un vers l'autre.

## Bon à savoir

- Les erreurs renvoyées par votre application sont concernées aussi. Pour garder les pages de l'application, réglez `REVERSE_PROXY_INTERCEPT_ERRORS` sur `no` pour ce site.
- Un code défini dans le réglage `ERRORS` de BunkerWeb, ou retiré de `INTERCEPTED_ERROR_CODES`, n'est pas géré par le plugin.
- Si une page HTML n'arrive pas jusqu'au visiteur, regardez les rapports de BunkerWeb : ModSecurity analyse aussi les réponses et peut en bloquer une qui ressemble à une fuite de données.

## Fonctionnement

| Fichier | Rôle |
| --- | --- |
| `errorpages/ui/blueprints/` | L'onglet : enregistre les règles dans la base de données de BunkerWeb |
| `errorpages/jobs/errorpages-sync.py` | Copie les règles de la base vers le cache, que le scheduler envoie à toutes les instances |
| `errorpages/errorpages.lua` | Applique les règles dans NGINX, à la place de la page d'erreur de BunkerWeb |

### Publier une nouvelle version

1. Changez le champ `version` de `errorpages/plugin.json`, sinon BunkerWeb ignore la mise à jour. Ne touchez pas aux champs du job (`name`, `file`, `every`, `reload`) : BunkerWeb effacerait les règles enregistrées.
2. Créez l'archive à la racine du dépôt :

   ```bash
   zip -r errorpages.zip errorpages
   ```

3. Joignez `errorpages.zip` à une nouvelle release.
