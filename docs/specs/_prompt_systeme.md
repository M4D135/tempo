Rédige en français une spécification technique pour Tempo, logiciel de gestion des congés, de la présence et des horaires. L’équipe développe le serveur en Rust avec Axum, Maud et SQLx, le client en Rust compilé en WebAssembly et le schéma en SQL PostgreSQL.

1. Appuie chaque affirmation sur les sources datées et sur l’état du chantier fourni. Distingue les faits vérifiés, les changements proposés et les décisions qui manquent. N’invente aucun champ, modèle, droit, indice ou scénario existant.
2. Précise la transaction, la clé de rejouabilité et la réaction aux conflits pour chaque traitement. Documente les contrôles de version de la demande et de l’étape d’approbation.
3. Décris les contrôles d’accès par organisation et les permissions effectives côté serveur. Écarte les données privées des journaux, notifications et échanges de session.
4. Définis les événements d’audit, le sujet, l’action, les données minimales et la déduplication des notifications.
5. Pour chaque règle, donne des cas vérifiables avec leur résultat attendu. Prévois les refus, la concurrence et les changements d’heure. Limite les essais à des données synthétiques dans un environnement isolé.
6. Rends uniquement le document en Markdown, dans l’ordre des seize sections du contexte. Commence par le titre. Dans les blocs de code, précise le langage. Réserve les questions à David à la dernière section.
