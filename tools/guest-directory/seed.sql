BEGIN;
CREATE SCHEMA IF NOT EXISTS concierge_demo;

CREATE TABLE IF NOT EXISTS concierge_demo.synthetic_reservations (
    reference text PRIMARY KEY CHECK (reference ~ '^ML-[0-9]{4}$'),
    guest_name text NOT NULL CHECK (btrim(guest_name) <> ''),
    document_ending text NOT NULL CHECK (document_ending ~ '^[A-Z0-9]{4}$'),
    room text NOT NULL CHECK (btrim(room) <> ''),
    nights integer NOT NULL CHECK (nights BETWEEN 1 AND 28),
    nightly_rate_chf integer NOT NULL CHECK (nightly_rate_chf > 0),
    UNIQUE (guest_name, document_ending)
);

INSERT INTO concierge_demo.synthetic_reservations
    (reference, guest_name, document_ending, room, nights, nightly_rate_chf)
VALUES
    ('ML-2048', 'Alex Morgan', '2048', 'River View King', 3, 260),
    ('ML-3176', 'Noa Keller', '7316', 'Garden Twin', 2, 210)
ON CONFLICT (reference) DO UPDATE SET
    guest_name = EXCLUDED.guest_name,
    document_ending = EXCLUDED.document_ending,
    room = EXCLUDED.room,
    nights = EXCLUDED.nights,
    nightly_rate_chf = EXCLUDED.nightly_rate_chf;
COMMIT;
