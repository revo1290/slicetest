CREATE TABLE users (id serial PRIMARY KEY, email text NOT NULL UNIQUE);
CREATE TABLE roles (id serial PRIMARY KEY, name text NOT NULL);
-- A row from a migration is in the template already: it is not what the app wrote.
INSERT INTO roles (name) VALUES ('admin');
