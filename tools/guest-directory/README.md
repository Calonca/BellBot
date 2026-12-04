# Pre-demo guest directory

The dedicated Neon project `long-sun-44045137` in Frankfurt holds the two fictional reservations in `mock_guests.concierge_demo.synthetic_reservations`. The iPad reads the exported JSON from its app bundle. It needs no database credential or network connection for reservation lookup.

On the operator's Mac, install Python 3, the Neon CLI and PostgreSQL's `psql` client. Sign in to the personal Neon organization that owns the project. From the repository root, refresh the directory before building the app.

```sh
python3 tools/guest-directory/directory.py export
```

This replaces `src/robot-sim/GuestDirectory.json` with the six fixture fields in booking-reference order. Confirm the fixture changes, then build the iPad app. The export requests the database credential through the authenticated CLI and passes it to the Postgres client in memory. Set `PGSSLROOTCERT` if your system uses a CA bundle elsewhere than `/etc/ssl/cert.pem`.

To restore the two demo bookings in the dedicated project, run the following command before the export.

```sh
python3 tools/guest-directory/directory.py seed
```

Only fictional names and four-character document endings belong in this table. Stay lengths start on the demo's check-in day.
