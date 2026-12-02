CREATE TABLE polls (id serial PRIMARY KEY, title text NOT NULL);
CREATE TABLE votes (id serial PRIMARY KEY, poll_id int NOT NULL REFERENCES polls (id), choice text NOT NULL);
