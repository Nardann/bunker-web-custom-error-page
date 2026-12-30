#!/usr/bin/env python3
"""Copie les règles enregistrées en base par l'interface web dans /var/cache/bunkerweb/errorpages.

Le scheduler envoie ensuite ce dossier à toutes les instances BunkerWeb puis les recharge.
Codes de sortie : 0 = rien de neuf, 1 = règles modifiées (rechargement nécessaire), 2 = erreur.
"""

from os import sep
from os.path import join
from pathlib import Path
from sys import exit as sys_exit, path as sys_path
from traceback import format_exc

for deps_path in [join(sep, "usr", "share", "bunkerweb", *paths) for paths in (("deps", "python"), ("utils",), ("db",))]:
    if deps_path not in sys_path:
        sys_path.append(deps_path)

from jobs import Job  # type: ignore
from logger import getLogger  # type: ignore

LOGGER = getLogger("ERRORPAGES-SYNC")
RULES_FILE = Path(sep, "var", "cache", "bunkerweb", "errorpages", "rules.json")
status = 0


def read_rules():
    return RULES_FILE.read_bytes() if RULES_FILE.is_file() else None


try:
    # À lire avant de créer Job, qui restaure déjà les fichiers depuis la base
    before = read_rules()
    JOB = Job(LOGGER, __file__)

    if JOB.db.get_job_cache_file(JOB.job_name, RULES_FILE.name, with_info=True, with_data=False) is None:
        RULES_FILE.unlink(missing_ok=True)
    elif not JOB.restore_cache():
        raise RuntimeError("impossible de restaurer les règles depuis la base de données")

    if read_rules() != before:
        LOGGER.info("Les règles des pages d'erreur ont changé")
        status = 1
except BaseException as e:
    status = 2
    LOGGER.debug(format_exc())
    LOGGER.error(f"Exception while running errorpages-sync.py :\n{e}")

sys_exit(status)
