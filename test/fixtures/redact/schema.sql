CREATE TABLE users (id integer PRIMARY KEY AUTOINCREMENT, email text NOT NULL, password_hash text NOT NULL, api_token text NOT NULL, ssn text);
