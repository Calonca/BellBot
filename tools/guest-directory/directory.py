"""Prepare the iPad's synthetic reservation directory on the operator's Mac."""

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from urllib.parse import unquote, urlsplit


HERE = Path(__file__).resolve().parent
OUTPUT = HERE.parents[1] / "src" / "robot-sim" / "GuestDirectory.json"
PROJECT = "long-sun-44045137"
DATABASE = "mock_guests"
EXPORT_SQL = """
SELECT json_build_object(
    'reference', reference,
    'guestName', guest_name,
    'documentEnding', document_ending,
    'room', room,
    'nights', nights,
    'nightlyRateCHF', nightly_rate_chf
)
FROM concierge_demo.synthetic_reservations
ORDER BY reference;
"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("seed", "export"))
    args = parser.parse_args()

    connection = subprocess.run(
        ["neon", "connection-string", "--project-id", PROJECT, "--database-name",
         DATABASE, "--role-name", DATABASE + "_owner", "--ssl", "verify-full",
         "--no-analytics"],
        check=True, stdout=subprocess.PIPE, text=True,
    ).stdout.strip()
    if not connection.startswith(("postgres://", "postgresql://")):
        sys.exit("Neon did not return a Postgres connection.")

    uri = urlsplit(connection)
    if uri.scheme not in ("postgres", "postgresql") or not uri.hostname or not uri.hostname.endswith(".neon.tech"):
        sys.exit("Expected a Neon Postgres endpoint.")
    db_env = {
        **os.environ,
        "PGDATABASE": DATABASE,
        "PGHOST": uri.hostname,
        "PGPORT": str(uri.port or 5432),
        "PGUSER": unquote(uri.username or ""),
        "PGPASSWORD": unquote(uri.password or ""),
        "PGSSLMODE": "verify-full",
        "PGSSLROOTCERT": os.environ.get("PGSSLROOTCERT", "/etc/ssl/cert.pem"),
        "PGCONNECT_TIMEOUT": "15",
    }
    sql = (HERE / "seed.sql").read_text() if args.command == "seed" else EXPORT_SQL
    result = subprocess.run(
        ["psql", "-X", "-w", "-qAt", "-v", "ON_ERROR_STOP=1"],
        input=sql, text=True, stdout=subprocess.PIPE,
        env=db_env,
        check=True,
    )
    if args.command == "seed":
        print("Seeded the synthetic reservations.")
        return

    guests = [json.loads(line) for line in result.stdout.splitlines()]
    if not guests:
        sys.exit("Empty directory. The current snapshot has been preserved.")
    with tempfile.NamedTemporaryFile(mode="w", dir=OUTPUT.parent, delete=False) as tmp:
        json.dump(guests, tmp, indent=2, ensure_ascii=False)
        tmp.write("\n")
    os.chmod(tmp.name, 0o644)
    os.replace(tmp.name, OUTPUT)
    print(f"Exported {len(guests)} synthetic reservations to {OUTPUT.name}.")


if __name__ == "__main__":
    main()
