-- Privilèges du rôle d'EXÉCUTION d'une base Tempo.
--
-- Appliqué par le rôle opérateur APRÈS les migrations : c'est lui qui possède
-- les objets. Le rôle applicatif ne reçoit que le strict nécessaire au
-- fonctionnement de l'application — aucune création d'objet, aucune création de
-- base ou de rôle.
--
-- Les deux rôles sont passés en variables psql et non en dur : la pile de test
-- utilise son propre opérateur (tempo_operator_test) et son propre rôle
-- applicatif (tempo_app_test). Un nom figé rendrait la pile de test inapplicable.
--
-- Usage :
--   psql -X -w -qAt -v ON_ERROR_STOP=1 \
--        -v operator_role=<rôle propriétaire> -v runtime_role=<rôle applicatif> \
--        -f sql/runtime-grants.sql

\set ON_ERROR_STOP on

-- Le rôle applicatif ne peut créer ni objet, ni schéma.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM :"runtime_role";
GRANT USAGE ON SCHEMA public TO :"runtime_role";

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO :"runtime_role";
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO :"runtime_role";

-- Les migrations futures sont portées par le rôle opérateur : le runtime les
-- reçoit sans intervention, mais toujours en écriture de lignes uniquement.
ALTER DEFAULT PRIVILEGES FOR ROLE :"operator_role" IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO :"runtime_role";
ALTER DEFAULT PRIVILEGES FOR ROLE :"operator_role" IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO :"runtime_role";

-- Rappel explicite : le runtime ne doit jamais pouvoir créer un objet.
--
-- « ALTER DEFAULT PRIVILEGES … IN SCHEMA public … ON SCHEMAS » est REFUSÉ par
-- PostgreSQL : les droits par défaut sur les SCHÉMAS ne peuvent pas être bornés
-- à un schéma (message « cannot use IN SCHEMA clause when using GRANT/REVOKE ON
-- SCHEMAS »). La clause est retirée : c'est la seule syntaxe valide, et elle est
-- plus large, donc plus protectrice — tout schéma que créerait l'opérateur à
-- l'avenir reste fermé au rôle d'exécution. La protection effective sur « public »
-- est déjà posée plus haut (REVOKE CREATE … FROM PUBLIC et REVOKE ALL … FROM
-- runtime, puis USAGE seul) ; le harnais d'intégration la vérifie par
-- has_schema_privilege plutôt que de la supposer.
ALTER DEFAULT PRIVILEGES FOR ROLE :"operator_role"
  REVOKE CREATE ON SCHEMAS FROM :"runtime_role";
ALTER DEFAULT PRIVILEGES FOR ROLE :"operator_role"
  REVOKE CREATE ON SCHEMAS FROM PUBLIC;
