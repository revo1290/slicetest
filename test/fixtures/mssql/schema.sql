CREATE TABLE authors (id bigint IDENTITY(1,1) PRIMARY KEY, name nvarchar(100) NOT NULL);
CREATE TABLE posts (
  id bigint IDENTITY(1,1) PRIMARY KEY,
  author_id bigint NOT NULL REFERENCES authors (id),
  title nvarchar(200) NOT NULL,
  published bit NOT NULL DEFAULT 0,
  status nvarchar(10) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'live')),
  slug AS lower(replace(title, ' ', '-')) PERSISTED
);
CREATE TABLE audit (id bigint IDENTITY(1,1) PRIMARY KEY, message nvarchar(200) NOT NULL);
CREATE TABLE categories (code nvarchar(20) PRIMARY KEY, label nvarchar(50) NOT NULL);
CREATE TABLE tags (id int IDENTITY(1,1) PRIMARY KEY, label nvarchar(20) NOT NULL, kind nvarchar(10) NOT NULL CHECK (kind IN ('topic', 'series')));
INSERT INTO categories VALUES ('news', 'News');
GO
CREATE VIEW published_posts AS SELECT p.id, p.title, a.name AS author FROM posts p JOIN authors a ON a.id = p.author_id WHERE p.published = 1;
GO
CREATE TRIGGER posts_audit ON posts AFTER INSERT AS
BEGIN
  SET NOCOUNT ON;
  INSERT INTO audit (message) SELECT CONCAT('post ', id) FROM inserted;
END
GO
