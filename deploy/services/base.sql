-- À exécuter UNE SEULE FOIS, sur le serveur retenu, par le DBA depuis
-- une autre base (par exemple postgres), hors transaction. Arrêt à la 1re erreur.
-- Faire ensuite provisionner les deux accès par le coffre de la plateforme.
-- Aucun mot de passe n'est défini par ce script.
CREATE ROLE tempo_operator_@ENV@ LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE tempo_@ENV@ LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE DATABASE tempo_@ENV@ OWNER tempo_operator_@ENV@ ENCODING 'UTF8' TEMPLATE template0;
REVOKE ALL ON DATABASE tempo_@ENV@ FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE tempo_@ENV@ TO tempo_@ENV@;
