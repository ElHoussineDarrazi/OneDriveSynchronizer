#!/usr/bin/env python3
"""
Déploiement SSH du projet OneDriveSynchronizer sur le NAS CasaOS/DietPi.

Usage :
    ODS_SSH_PASS='motdepasse' python3 deploy-ssh.py [host] [user] [remote_dir]

Par défaut : host=192.168.1.118, user=root, remote_dir=/opt/OneDriveSynchronizer

Étapes :
  1. Archive le projet local (hors .git, node_modules, dist, .angular)
  2. Transfère l'archive en SFTP sur la machine distante
  3. Extrait dans remote_dir puis `docker compose up -d --build`
  4. Vérifie les conteneurs, le backend (/api/health) et le frontend (HTTP 200)
"""
import base64
import os
import sys
import tarfile
import tempfile

import paramiko

PROJECT_DIR = os.path.dirname(os.path.abspath(__file__))
EXCLUDE_DIRS = {".git", "node_modules", "dist", ".angular", "data", "certs"}
EXCLUDE_FILES = {"deploy-ssh.py", ".env"}


def build_archive() -> str:
    fd, path = tempfile.mkstemp(prefix="ods-", suffix=".tar.gz")
    os.close(fd)

    def filter(tarinfo: tarfile.TarInfo) -> tarfile.TarInfo | None:
        parts = tarinfo.name.split("/")
        if any(p in EXCLUDE_DIRS for p in parts):
            return None
        base = parts[-1]
        if base in EXCLUDE_FILES or base.startswith("._") or base == ".DS_Store":
            return None
        return tarinfo

    with tarfile.open(path, "w:gz") as tar:
        tar.add(PROJECT_DIR, arcname=".", filter=filter)
    return path


def run(client: paramiko.SSHClient, command: str, timeout: int = 1200) -> int:
    print(f"\n$ {command}", flush=True)
    _, stdout, stderr = client.exec_command(command, timeout=timeout)
    chan = stdout.channel
    # Lecture en direct pour suivre le build Docker
    while True:
        data = chan.recv(65536)
        if not data:
            break
        sys.stdout.write(data.decode(errors="replace"))
        sys.stdout.flush()
    err_text = stderr.read().decode(errors="replace")
    if err_text.strip():
        sys.stderr.write(err_text)
    return chan.recv_exit_status()


def main() -> int:
    host = sys.argv[1] if len(sys.argv) > 1 else os.environ.get("ODS_SSH_HOST", "192.168.1.118")
    user = sys.argv[2] if len(sys.argv) > 2 else os.environ.get("ODS_SSH_USER", "root")
    remote_dir = sys.argv[3] if len(sys.argv) > 3 else os.environ.get("ODS_REMOTE_DIR", "/opt/OneDriveSynchronizer")
    password = os.environ.get("ODS_SSH_PASS", "")
    if not password:
        print("ERREUR : définissez la variable d'environnement ODS_SSH_PASS", file=sys.stderr)
        return 2

    archive = build_archive()
    size_mo = os.path.getsize(archive) / (1024 * 1024)
    print(f"Archive locale : {archive} ({size_mo:.2f} Mo)")

    client = paramiko.SSHClient()
    client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    client.connect(host, username=user, password=password, timeout=15,
                   banner_timeout=15, auth_timeout=15)
    print(f"Connecté en SSH à {user}@{host}")

    try:
        # Dropbear : pas de SFTP, stdin instable, commandes longues rejetées
        # (~4 Ko OK, 30 Ko KO). Transfert par morceaux base64 de 3 Ko avec
        # append, assemblés directement dans l'archive distante.
        remote_archive = "/tmp/ods-sync.tar.gz"

        def _run(command: str, timeout: int = 300) -> int:
            _, stdout, _ = client.exec_command(command, timeout=timeout)
            stdout.read()
            return stdout.channel.recv_exit_status()

        archive_bytes = open(archive, "rb").read()
        if _run(f"rm -f {remote_archive}") != 0:
            print("ÉCHEC préparation distante", file=sys.stderr)
            return 1
        offset = 0
        sent = 0
        while offset < len(archive_bytes):
            chunk = archive_bytes[offset:offset + 3000]
            offset += len(chunk)
            chunk_b64 = base64.b64encode(chunk).decode()
            rc = _run(f"printf '%s' '{chunk_b64}' | base64 -d >> {remote_archive}")
            if rc != 0:
                print(f"ÉCHEC transfert du morceau à {offset} octets (code {rc})", file=sys.stderr)
                return 1
            sent += 1
            print(f"  morceau {sent} envoyé ({offset}/{len(archive_bytes)} octets)", flush=True)
        print(f"Archive transférée : {remote_archive}")

        rc = run(client, f"mkdir -p {remote_dir} && tar -xzf {remote_archive} -C {remote_dir}")
        if rc != 0:
            print(f"ÉCHEC extraction (code {rc})", file=sys.stderr)
            return 1

        # Déployer le .env local séparément (jamais dans l'archive ci-dessus)
        local_env = os.path.join(PROJECT_DIR, ".env")
        remote_env = f"{remote_dir}/.env"
        if os.path.exists(local_env):
            env_b64 = base64.b64encode(open(local_env, "rb").read()).decode()
            if _run(f"printf '%s' '{env_b64}' | base64 -d > {remote_env} && chmod 600 {remote_env}") != 0:
                print("ÉCHEC transfert .env", file=sys.stderr)
                return 1
            print(f".env déployé sur {remote_env} (chmod 600)")
        else:
            print("AVERTISSEMENT : aucun .env local trouvé, auth Microsoft non configurée sur le NAS", file=sys.stderr)

        rc = run(client, f"cd {remote_dir} && docker compose up -d --build")
        if rc != 0:
            print(f"ÉCHEC docker compose (code {rc})", file=sys.stderr)
            return 1

        rc = run(client, f"cd {remote_dir} && docker compose ps")
        if rc != 0:
            print(f"ÉCHEC docker compose ps (code {rc})", file=sys.stderr)
            return 1

        healthy = True
        rc = run(client, "curl -s -m 10 http://127.0.0.1:3000/api/health; echo")
        if rc != 0:
            healthy = False
        rc = run(client, "curl -s -o /dev/null -w 'frontend HTTP %{http_code}\\n' -m 10 http://127.0.0.1:8080/")
        if rc != 0:
            healthy = False

        # Verification HTTPS (si un certificat est monte dans ./certs sur le NAS) :
        # - https://127.0.0.1:9443/api/health doit repondre ok
        # - http://127.0.0.1:8080 doit rediriger (301) vers HTTPS
        # En l'absence de certificat, l'entrypoint sert du HTTP pur : on ne
        # fait pas echouer le deploiement, on signale juste le mode.
        https_port = os.environ.get("HTTPS_HOST_PORT", "9443")
        rc_h = run(client, f"curl -sk -m 10 https://127.0.0.1:{https_port}/api/health; echo")
        if rc_h == 0:
            rc_r = run(client, "curl -s -m 10 -o /dev/null -w 'HTTP %{http_code} -> %{redirect_url}\\n' http://127.0.0.1:8080/")
            if rc_r != 0:
                healthy = False
        else:
            print("\n[HTTPS] curl vers le port HTTPS echoue : aucun certificat monte ? "
                  "Le frontend sert en HTTP pur sur 8080 (fallback). "
                  "Pour activer le HTTPS, genere un certificat dans ./certs sur le NAS (voir README).")

        print("\n=== DÉPLOIEMENT TERMINÉ ===" if healthy else "\n=== DÉPLOIEMENT TERMINÉ AVEC ERREURS ===")
        return 0 if healthy else 1
    finally:
        client.close()
        os.unlink(archive)


if __name__ == "__main__":
    sys.exit(main())
