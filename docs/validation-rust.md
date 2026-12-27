# Continuité des contrôles de Tempo

La référence est le commit Git `07afb3bcd605c980775a0c04abd1fc6873133b36`. Cette table permet de retrouver les contrôles par fonction, même lorsque plusieurs anciens fichiers sont réunis dans un même test Rust. Elle couvre les noms des 294 fichiers unitaires, 105 fichiers d’intégration et 44 fichiers de parcours de la référence. Certains tests historiques inspectaient du texte TypeScript ou un arbre React. Les contrôles actuels ciblent le résultat métier, la réponse HTTP, le DOM ou les fichiers produits. Un rapprochement par sujet ne prouve pas l’équivalence de chaque assertion ni le rendu à l’identique.

Les chemins d’origine se reconstruisent avec `tests/unit/<nom>.test.ts`, `tests/integration/<nom>.test.ts` ou `tests/e2e/<nom>.spec.ts`. On peut consulter une version précise avec `git show 07afb3b:tests/e2e/release-smoke.spec.ts`. Les noms sous « Contrôles Rust » sont recherchables avec `cargo test --locked -- --list`. Pour les cas PostgreSQL et Chrome, utiliser la commande de vérification décrite dans le guide de développement.

## Données de référence

Les fichiers de `tests/fixtures` servent aux tests reproductibles. Les jeux JSONL compressés contiennent exclusivement des données synthétiques et se lisent avec un décompresseur gzip. Le test `tests/reference.rs` compare le contenu, les messages d’erreur et l’ordre des listes.

| Jeu | Vérification |
| --- | --- |
| `decisions` | 12 282 appels du moteur provenant de 10 969 comparaisons de congés, approbations, couverture, calendrier férié et livre comptable. Les 1 313 appels supplémentaires vérifient les bornes du catalogue avant son calcul. |
| `working-time`, `rest` | 420 calculs de temps de travail et 350 analyses du repos. |
| `calendar`, `school` | 720 périodes, fenêtres et liens du calendrier et 64 situations de couverture scolaire. |
| `reconcile`, `csv` | 511 rapprochements et 14 chaînes d’export comparées intégralement. |
| `attendance.jsonl.gz` | 288 empreintes de journée recalculées dans `rust/web/clock_tag.rs`. |
| `pages.txt`, `routes.txt` | Les méthodes des 84 chemins de pages et 44 opérations de 39 routes sont interrogées dans Axum par `historical_routes_and_methods`. |

## Limites de la recette locale

Le navigateur communique par tubes avec la commande de captures. Le routeur est appelé en mémoire et seule la base temporaire écoute sur la boucle locale. Ces parcours couvrent notamment les thèmes, la navigation mobile et au clavier, le repli et la réouverture du menu, le choix d’un emoji, le choix des demi-journées, le brouillon, le retour de focus et la perte d’une confirmation de pointage. Le navigateur mobile ouvre aussi les 25 combinaisons des cinq affichages et cinq périodes du calendrier. Il contrôle la largeur de la page, la surface du calendrier et les deux options sélectionnées. Les autres contrôles HTTP traversent directement le routeur.

Les tests du relais se font sur flux en mémoire, ceux du courrier et de la fédération utilisent des données et des fournisseurs simulés. Les contrôles des installations, des sauvegardes et du VPS exercent les formats, permissions, plans de commande, copies isolées et échecs simulés. Ils ne constituent pas une recette d’exploitation sur une machine Linux, un proxy réel, un annuaire ou un serveur de messagerie.

### Lecture des résultats de comparaison

Pour une comparaison d’écran, utiliser les mêmes données de démonstration, la même date civile, le même profil et le même thème. Vérifier séparément le chemin final, le statut HTTP, les éléments visibles et le résultat des actions. Les éléments situés sous la ligne de flottaison et les dialogues fermés nécessitent des contrôles complémentaires.

- Sur les écrans de décision, vérifier que le solde de la catégorie ne s’affiche que pour un lecteur habilité. Une demande en attente affiche l’impact sur les équipes. La chronologie du nouveau titulaire masque les commentaires d’une demande réattribuée. Ces cas relèvent de `access_and_private_reason_audit` et de `successive_steps_and_browser_forms`.
- Sur le suivi d’équipe, combiner une recherche sans accents et un état. Rétablir ensuite la liste complète. Le test `current_team_scope_clock_and_search` contrôle également le périmètre et les valeurs invalides.
- Sur le dossier de droits, une seule décision est sélectionnable. La confirmation reste obligatoire et l’annulation possède sa propre action. Le test `splitting_concurrent_decisions_and_same_submission` vérifie le formulaire et le traitement des envois concurrents.
- Pour chaque navigation HTML, comparer la suite entière des chemins, des paramètres et des statuts. Après authentification, les redirections historiques effectuées en cours de rendu renvoient un document HTML 200 avec une destination locale, une actualisation immédiate et un lien de secours. Les visiteurs anonymes sont directement orientés vers la connexion avec le statut 307, y compris depuis les anciens favoris. Vérifier séparément les refus des API et les redirections après envoi d’un formulaire. Les tests `browser_navigation_does_not_change_permissions_or_api_responses`, `only_internal_page_transitions_become_documents` et `transition_escapes_query_and_keeps_response_headers` couvrent ces différences.

- Dans la messagerie, saisir un brouillon avant et après le choix du destinataire. Vérifier le filtrage par adresse, le déplacement au clavier et la fermeture par Échap. Retirer le destinataire doit conserver le texte et bloquer l’envoi. Le parcours Chrome de `tempo verify --browser` contrôle également le changement de destinataire au clavier.
- Dans la liste du calendrier, vérifier le retour à aujourd’hui, les périodes scolaires et les repères fériés superposés. Les actions de congé et d’abonnement restent accessibles dans le volet au-dessus de la liste.
- À la création d’un programme de recharge, la première date reste à choisir. Vérifier la quantité initiale de deux jours, le 15 du mois et le mois de janvier en cadence annuelle. Une échéance ponctuelle ne transmet aucune valeur de récurrence à l’aperçu. Le test `recharge_occurrences_freeze_quantity_defer_and_revoke` contrôle le verrouillage de la confirmation.
- Dans Messages du jour, changer le corps du texte au clavier et rétablir sa valeur initiale. Vérifier que le sélecteur de couleur et la saisie hexadécimale se mettent à jour dans les deux sens. Le bouton de rétablissement retire la surcharge de couleur. Le module désactivé permet de préparer les réglages partagés et bloque leur enregistrement.

## Index par fonction

## Présence, badgeuse et bilans

- **Unité** · `attendance-actions`, `attendance-admin-history`, `attendance-expected`, `attendance-features`, `attendance-next`, `attendance-policy`, `attendance-reminders`, `attendance-review-queue`, `attendance-service-day`, `attendance-working-time`, `attendance`, `mobile-badgeuse`, `personal-clock-ui`, `presence`, `privacy-notice`, `published-presence`, `team-attendance-now`
- **Intégration** · `attendance-corrections`, `attendance-export`, `attendance-latest`, `attendance-next`, `attendance-open-session`, `attendance-review-queue`, `attendance-team-day`, `attendance`, `mobile-web-clock`, `team-attendance-now`
- **Parcours** · `attendance-next`, `attendance-review-queue`, `badgeuse-quotidien`, `mobile-badgeuse`
- **Contrôles Rust** · `clock_replay_stale_snapshot_and_historical_access`, `clock_correction_decision_and_approved_time`, `attendance_period_published_half_leave_and_pagination`, `attendance_queue_keeps_old_open_sessions_but_never_self`, `attendance_reminder_repeat_safe_and_later_manager_escalation`, `current_team_scope_clock_and_search`

## Échanges, remplacements et équité

- **Unité** · `exchanges-board`, `shift-equity-capacity`, `shift-exchanges`
- **Intégration** · `shift-exchanges`
- **Parcours** · `shift-exchanges`
- **Contrôles Rust** · `swap_requires_peer_and_independent_manager_and_is_atomic`, `swap_read_only_stale_response_and_expiry_replay`, `swap_replacement_rechecks_membership_and_expires_related_requests`

## Relève et compétences

- **Unité** · `shift-handovers`, `skill-coverage-panel`, `skills-validity`
- **Intégration** · `shift-handovers-skills`
- **Parcours** · `shift-handovers-skills`, `skill-coverage`
- **Contrôles Rust** · `logbook_versions_require_team_readers_and_survive_deactivation`, `qualification_history_is_scoped_and_versioned`

## Règles de repos et horaires

- **Unité** · `civil-timezone`, `dates`, `format-instant`, `rest-planning`, `shift-time`, `team-planning-working-time`, `time-of-day`, `time-zone-formatters`, `working-time-average`, `working-time-break-stretch`, `working-time-change-notice-dst`, `working-time-context-days`, `working-time-notices`, `working-time-weekly-rest`
- **Intégration** · `planning-working-time`, `working-time-window`
- **Contrôles Rust** · `labor_rules_and_civil_time`, `rest_planning_history_and_alerts`

## Calendrier, export visuel et abonnements

- **Unité** · `calendar-all-teams-migration`, `calendar-display`, `calendar-export-security`, `calendar-grouping`, `calendar-holidays`, `calendar-page-access`, `calendar-pref-security`, `calendar-sauge-year`, `calendar-selection-ui`, `calendar-subscription-feed`, `calendar-subscription-security`, `calendar-visual-export`, `calendar-visual-pagination`, `calendar-window`, `calendar-year`, `export-sauge-xlsx`, `ics`, `public-assets`
- **Intégration** · `calendar-page-render`, `calendar-visual-export`
- **Parcours** · `calendar-acl`, `calendar-display`, `calendar-markers`, `calendar-periods`, `calendar-visual-export`
- **Contrôles Rust** · `calendar_windows_and_links`, `calendar_displays_markers_and_privacy`, `calendar_teams_assignment_bounds_and_preference`, `calendar_selection_and_night_planning`, `visual_render_pdf_png_and_stale_preview`, `visual_download_masks_private_labels_and_rechecks_rights`, `spreadsheet_sauge_half_day_template_and_formula_safety`, `ics_privacy_subscription_narrowing_and_deactivation`, `subscription_rotation_revoke_and_rate_limit`

## Congés scolaires et jours fériés

- **Unité** · `french-holidays`, `school-holidays`
- **Intégration** · `holiday-catalog`, `holiday-years`
- **Contrôles Rust** · `school_vacations_and_coverage`, `holiday_catalogs_preserve_manual_days_and_switch_school_zone`, `leave_decisions_and_ledger`

## Comparaison et reprise de classeurs

- **Unité** · `admin-import-navigation`, `excel-admin-actions`, `excel-colors`, `excel-reconciliation-service`, `excel-reconciliation`, `excel-workbook`, `import-surface-retired`, `planning-import-rules`, `planning-import`, `user-import-permissions`, `user-import-xlsx`, `user-import`
- **Intégration** · `excel-reconciliation`, `identity-user-import`, `planning-import`
- **Parcours** · `excel-reconciliation`
- **Contrôles Rust** · `excel_mapping_colors_and_reconciliation`, `comparison_validates_upload_limits_and_only_audits_totals`, `planning_import_checks_snapshot_and_never_charges_a_balance`, `user_import_is_scoped_atomic_and_manager_order_independent`

## Saisie des absences par l’équipe

- **Unité** · `team-recording`
- **Intégration** · `record-team-absence`
- **Parcours** · `team-absence-record`
- **Contrôles Rust** · `manager_recording_preview_privacy_and_cancellation`, `observing_an_absence_does_not_grant_balance_rights`

## Simulations et publication du planning

- **Unité** · `dated-revision`, `planning-settings-ui`, `team-planning-advanced`, `team-planning-budget`, `team-planning-change-notice`, `team-planning-edit`, `team-planning-next.integration`, `team-planning-visual`, `team-planning`, `team-rotation-groups`
- **Intégration** · `planning-change-notice`, `team-planning-locks`, `team-planning-visual`, `team-planning`, `team-rotation-groups`
- **Parcours** · `planning-advanced`, `planning-visual`, `team-cycles`, `team-operations`, `team-rotation-groups`
- **Contrôles Rust** · `publish_after_simulation_rechecks_inputs_and_replaces_once`, `shift_custom_breaks_replacement_and_warning_confirmation`, `rotation_group_all_or_none_and_dated_secondary_member`, `revisions_require_confirmation_and_assignment_dates_are_exclusive`

## Événements et habilitations des équipes

- **Unité** · `activity-continuity-migration`, `activity-presence-access`, `agencies-map-layout`, `sites`, `team-admin-actions`, `team-assignment`, `team-event-presentation`, `team-event-service-access`, `team-events-migration`, `team-events`, `team-membership`, `team-rule-editors`, `team-rule-scope`, `team-setup`
- **Intégration** · `team-memberships`, `team-setup`
- **Parcours** · `team-setup`
- **Contrôles Rust** · `event_configuration_editor_history_and_scope`, `team_admin_membership_and_editor_scope`, `continuity_requires_both_permission_and_an_active_assignment`, `sites_restrict_references_and_map_only_active_locations`, `setup_steps_share_their_forms_and_evaluate_the_selected_date`

## Identité partagée, rattachement et migration

- **Unité** · `admin-identity-screen`, `dev-identity-mapping`, `identity-authority-url`, `identity-origin-runtime-store`, `identity-sandbox-provisioning`, `identity-transition-guard`
- **Intégration** · `dev-admin-login-race`, `dev-admin-provisioning`, `dev-identity-independent`, `dev-identity-migration`, `identity-authority-server`, `identity-host-migration`, `shared-identity`
- **Parcours** · `identite-commune`
- **Contrôles Rust** · `identity_service_requires_distinct_credentials`, `identity_proof_serializes_and_revokes_sessions`, `host_migrates_on_proof_client_honors_revocation_and_outages`, `dev_provision_requires_authority_origin_and_never_grants_admin`, `installation_authority_probes_distinguish_missing_subject_and_route`

## SSO, choix du locataire et secrets

- **Unité** · `oidc-routes-security`, `oidc-tenant-binding`, `oidc`, `sso-secret`, `sso-settings`
- **Intégration** · `audit-sso-secret`, `oidc-protocol`
- **Contrôles Rust** · `single_tenant_scoping_settings_and_signed_login`

## Droits, profils et isolation des organisations

- **Unité** · `account-protection`, `acl-fresh-permissions`, `acl-hierarchical-grades-migration`, `acl-json-filter`, `acl-profiles`, `acl-user-overrides`, `admin-account-security`, `admin-role-fallback-safety`, `migrate-acl-safety`, `roles-actions-hierarchy`, `roles-actions-safety`, `system-roles`, `tenant-isolation`
- **Intégration** · `system-admin-permissions-migration`
- **Contrôles Rust** · `permission_grades_protect_management_and_overrides_are_tenant_local`, `first_custom_role_preserves_existing_access`, `accounts_are_scoped_and_changes_are_atomic`

## Fin de contrat, suppression et reprise de demandes

- **Unité** · `admin-temporary-contract-ui`, `state-offboard`, `sweep-log-privacy`, `temporary-contract`, `transfer-repair`
- **Intégration** · `admin-temporary-contract`, `offboarding-approval-reassign`, `offboarding`, `transfer-repair`, `transferred-request-texts`, `user-deletion`
- **Parcours** · `admin-temporary-contract`
- **Contrôles Rust** · `offboarding_refunds_once_then_erases_free_text_but_keeps_history`, `offboarding_moves_pending_approvals_and_balance_adjustments`, `offboarding_preserves_ongoing_requests_and_does_not_disclose_drafts`, `repair_checks_provenance_and_replay`

## Exercices et clôture

- **Unité** · `carryover-limit`, `close-year-options`, `closeout-period`, `closeout-security`, `closeout`, `leave-period-action`
- **Intégration** · `closeout-ledger`, `leave-period-engine`, `unfunded-exercise`
- **Contrôles Rust** · `leave_decisions_and_ledger`, `closeout_carries_debt_expires_credit_and_replays`, `cancel_once_and_settle_across_closed_years`, `financial_cli`

## Acquisition et rattrapage

- **Unité** · `accrual-catchup`, `accrual-job`, `monthly-accrual`
- **Intégration** · `accrual-catchup`, `accrual-idempotency`
- **Parcours** · `accrual-catchup`
- **Contrôles Rust** · `monthly_rates_catchup_approval_rechecks_policy_and_duplicates`, `financial_cli`

## Soldes, corrections et livre comptable

- **Unité** · `balance-adjustment-offboarding`, `balance-adjustment`, `balance`, `bulk-allocation`, `dev-allocation-options`, `ledger-guard`
- **Intégration** · `balance-adjustments`, `bulk-allocation`, `reservation-cycles`, `t4-integrity-ledger`
- **Parcours** · `bulk-credits`
- **Contrôles Rust** · `leave_decisions_and_ledger`, `adjustment_replay_and_account_credit`, `balances_preview_is_bound_to_eligibility_and_protected_corrections_are_explicit`, `personal_years_ledger_holiday_and_tabs`, `financial_cli`

## Programmes de recharge et projections

- **Unité** · `projection-alerts`, `projection-page-access`, `projection-service`, `projection`, `recharge-programs`
- **Intégration** · `projection-batch`, `recharge-programs`
- **Parcours** · `recharges`
- **Contrôles Rust** · `recharge_occurrences_freeze_quantity_defer_and_revoke`, `recharge_catchup_uses_initial_recipient_and_cannot_repeat`, `projections_only_count_days_and_use_active_manager_scope`

## Relais volontaire et délégations

- **Unité** · `handover`, `validation-handover`
- **Intégration** · `delegation-escalation`, `handover`
- **Parcours** · `handover-consent`, `handover`
- **Contrôles Rust** · `handover_has_its_own_version_and_confidential_scope`, `delegation_validates_scope_and_serializes_overlaps`, `delegation_keeps_delegator_authorized`

## Droits, règles et ordre des départs

- **Unité** · `departure-order`, `family-leave-catalog`, `leave-entitlement`, `leave-rules-action`, `leave-rules`, `risk-windows`
- **Intégration** · `departure-order-permission-migration`, `departure-orders`, `family-leave-catalog`, `leave-entitlement-permission-migration`, `leave-entitlements`, `leave-rules-permission-migration`, `leave-rules`, `policy-validity`
- **Parcours** · `departure-orders`, `leave-entitlements`, `leave-rules`
- **Contrôles Rust** · `splitting_concurrent_decisions_and_same_submission`, `sick_carryover_requires_declaration_and_never_exceeds_expired`, `departure_rechecks_scope_and_records_individual_information_once`, `absence_catalogue_and_policy_changes_are_scoped_and_atomic`, `sensitive_period_scoping_in_submission`

## Raccourcissement et annulation

- **Unité** · `shortening`
- **Intégration** · `cancellation-guard`, `shortening-period`, `shortening`
- **Contrôles Rust** · `shortening_recalculates_after_decision_or_direct`, `decision_and_cancellation_are_atomic`

## Téléchargements et lecture des motifs

- **Unité** · `export-completeness`, `personal-export`, `private-reason`, `provision-export`, `request-interchange`
- **Intégration** · `personal-export`, `private-reason-read-audit`, `request-exports`
- **Parcours** · `personal-data`
- **Contrôles Rust** · `personal_export_owns_data_hides_transfers_and_limits_frequency`, `csv_content_and_escaping`, `csv_exports_obey_scope_dates_and_privacy`, `access_and_private_reason_audit`

## Circuit de validation et couverture

- **Unité** · `approval-inbox`, `approvals-api`, `consecutive`, `contiguous-block`, `coverage`, `decision-inbox-service`, `decision-inbox`, `direct-leave`, `duration`, `period`, `state`, `validation-actions`, `workflow`
- **Intégration** · `contiguous-limits`, `validations-balance-visibility`
- **Parcours** · `decision-inbox`
- **Contrôles Rust** · `leave_decisions_and_ledger`, `submit_checks_coverage_and_reserves_once`, `trusted_direct_leave`, `request_changes_resubmit_reject`, `successive_steps_and_browser_forms`, `approval_updates_charged_quantity_with_calendar`, `simulation_and_approvals_api`

## Formulaire, brouillons et assistance

- **Unité** · `form-values`, `leave-assistance-access`, `leave-assistance`, `leave-form`, `leave-grouping`, `optional-leave-comment`, `personal-actions`
- **Intégration** · `leave-minor-fixes`
- **Parcours** · `wizard-assistance-race`
- **Contrôles Rust** · `create_personal_draft`, `edit_and_reopen_own_request`, `assistance_simulates_without_writes_and_submit_keeps_draft`, `assistance_counts_pending_without_reservation`, `wizard_resumes_draft_without_side_effects_and_rejects_stale_assistance`

## Courrier et liens de décision

- **Unité** · `email-outbox`, `email-transport`, `one-click-route-security`, `one-click`
- **Intégration** · `email-outbox`, `one-click-http`
- **Contrôles Rust** · `mail_link_requires_confirm_and_validates_once`, `mail_queue_rechecks_recipients_and_keeps_stable_delivery_id`

## Messagerie et notifications

- **Unité** · `decision-reminders`, `messaging-history-ui`, `messaging-module-switch`, `notification-target`, `reminder-job-access`
- **Intégration** · `inbox`
- **Contrôles Rust** · `messaging_and_notifications`, `reminders_use_current_step_event_membership_and_privacy`

## Avatars et préférences personnelles

- **Unité** · `avatar-actions-security`, `avatar-framing`, `avatar-route-access`, `birthdays`, `default-avatar`, `default-team-avatar`, `prefs-route`, `team-avatar-migration`, `team-avatar-route`, `team-avatar-service`
- **Intégration** · `birthday-privacy`
- **Contrôles Rust** · `unauthenticated_images_return_empty_responses_without_changing_json_errors`, `shared_calendar_settings_and_palette_persist_for_the_signed_in_user`, `private_picture_lifecycle`, `profile_birthday_and_notifications`

## Textes publics et assistance

- **Unité** · `docs-content`, `docs-inline`, `docs-operations`, `legal-text-help`, `legal-texts`, `public-legal-text`
- **Intégration** · `legal-texts`
- **Parcours** · `legal-texts`, `textes-publics-interface`
- **Contrôles Rust** · `publish_texts_keeps_other_settings_and_limits_scope`, `docs_and_calendar_preferences_obey_live_rights`

## Vitrine et accès initial

- **Unité** · `bootstrap-prod-guard`, `commercial-surfaces-retired`, `demo-surface-retired`, `first-run-setup`, `public-landing`
- **Intégration** · `first-run-setup`
- **Contrôles Rust** · `public_home_is_opt_in_and_does_not_expose_internal_documentation`, `public_request_is_idempotent_and_host_creation_atomic`, `single_first_admin_and_configuration`

## Fonctions par équipe et pilotage

- **Unité** · `feature-configuration`, `feature-navigation-access`, `feature-profiles`, `feature-settings-ui`, `pilotage-page`, `pilotage-presence`, `pilotage-skills`
- **Intégration** · `feature-configuration`, `feature-module-workflows`, `feature-workflows`, `organization-settings-lock`
- **Parcours** · `feature-configuration`
- **Contrôles Rust** · `feature_settings_scope_mirrors_concurrency_and_inheritance`, `pilotage_only_managed_teams_dated_members_and_current_decisions`, `navigation_scopes_preferences_and_disabled_history`

## Accueil, navigation et utilisation sur mobile

- **Unité** · `accessibility-targets`, `animated-number`, `app-manifest`, `interface-divers`, `nav-order`, `navigation-loading-style`, `runtime-environment`, `theme-contrast`
- **Intégration** · `shell-counters`
- **Parcours** · `finition-interface`, `ui-resilience`
- **Contrôles Rust** · `browser_navigation_does_not_change_permissions_or_api_responses`, `navigation_scopes_preferences_and_disabled_history`, `palette_sees_only_current_eligible_accounts_and_respects_revocation`, `dashboard_cards_honor_visibility_without_hiding_actions`, `historical_routes_and_methods`

## Authentification, requêtes et périmètre des pages

- **Unité** · `admin-optional-last-name`, `api-rate-limit`, `auth-guards`, `auth-password-cost`, `csp`, `login-identifier`, `login-lock`, `page-guards`, `person-name`, `rate-limit`, `server-action-input`, `server-reachable`
- **Contrôles Rust** · `readiness_csrf_and_anonymous_budgets`, `postgres_http`, `historical_routes_and_methods`

## Parcours transversaux

- **Unité** · `transactions-retry`
- **Intégration** · `final-review-regressions`, `guardrails`, `serializable-retry`
- **Parcours** · `nouvelles-features`, `p0-metier`, `parcours`, `release-smoke`
- **Contrôles Rust** · `historical_routes_and_methods`, `postgres_http`, `submit_checks_coverage_and_reserves_once`, `closeout_carries_debt_expires_credit_and_replays`, `shift_custom_breaks_replacement_and_warning_confirmation`

## Conservation et anonymisation

- **Unité** · `retention-cli`, `retention-service`, `retention`, `rgpd-doc-coherence`
- **Intégration** · `dev-anonymization`, `retention-categories`, `retention-dry-run`
- **Parcours** · `retention`
- **Contrôles Rust** · `retention_is_scoped_confirmed_and_repeatable`, `financial_cli`

## Jeux de test et mesures de charge

- **Unité** · `benchmark-volume`, `e2e-project-database`
- **Intégration** · `e2e-disposable-database`, `seed-purge`
- **Contrôles Rust** · `volume_measures_full_result_sets_and_only_removes_its_own_rows`, `volume_measures_large_and_cleans_up`, `novatech_demonstrates_real_workflows_without_implicit_purge`, `server_guard_accepts_only_two_local_targets`

## Bandeau, messages et anniversaires

- **Unité** · `ambience-layer`, `ambience`, `celebrations`, `daily-message-appearance`, `daily-message-catalog`, `daily-message-feature-switch`, `daily-message-led`, `daily-message-manager`, `daily-message-optional-title`, `daily-messages-migration`, `daily-messages-service`, `daily-messages`
- **Contrôles Rust** · `daily_catalog_permissions_selection_copy_and_disabled_teams`, `birthdays_are_private_by_default_and_seasonal_styles_are_validated`

## Garde des bases et migrations

- **Unité** · `check-migrations`, `database-target`, `deployment-data-guards`, `prisma-command-target`, `prisma-pg`, `write-target`
- **Intégration** · `prisma-command-guard`, `prisma-pg`
- **Contrôles Rust** · `database_guard`, `historical_additive_scripts`, `ordered_atomic_scripts`, `database_and_role_are_not_interchangeable`

## Remise à zéro et empreintes

- **Unité** · `environment-reset-actions`, `environment-reset-cli`, `environment-reset-domain`
- **Intégration** · `business-fingerprint`, `environment-reset-maintenance`, `environment-reset`
- **Parcours** · `remise-a-zero`
- **Contrôles Rust** · `single_first_admin_and_configuration`, `stable_read_only_aggregates`, `database_inventory_and_operator_boundary`, `protected_and_resumable`

## Sauvegardes et restauration

- **Unité** · `backup-offsite`, `backup-script`, `linux-backup-restore`, `restore-test-dump`
- **Intégration** · `initial-restore-guard`
- **Contrôles Rust** · `validates_before_any_extraction`, `newest_pair_must_be_recent_and_intact`, `verify_volume_bytes_inventory_and_tenant_before_restore`, `empty_dump_and_isolated_copy`, `upload_swap_rolls_back_even_after_failed_start`

## Proxy, contrôle des hôtes et relais

- **Unité** · `linux-proxy-adresses`, `linux-proxy-env-validation`, `linux-public-probe-diagnostic`, `linux-relais`, `validate-vhost`
- **Contrôles Rust** · `protected_routes`, `stable_hide_and_tls`, `trust_only_explicit_relay`, `bidirectional_including_half_close`, `negotiated_protocol`

## Mises à jour et retour arrière

- **Unité** · `rollback-release`
- **Intégration** · `linux-update-rollback`
- **Contrôles Rust** · `approval_of_rollback_requires_exact_receipt`, `additive_changes_per_database_and_strict_rollback`

## Installation et fonctionnement hors ligne

- **Unité** · `dual-runtime-deployment`, `install-resources`, `linux-auto-install`, `linux-deployment-package`, `linux-first-run-offline`, `linux-install-menu`, `linux-install-wizard`, `linux-locale`, `linux-no-outbound`, `linux-offline-launcher`, `linux-release-package`, `linux-single-file-installer`
- **Intégration** · `linux-deployment-package`
- **Contrôles Rust** · `rust_image_contract`, `reproducible_source_and_elf`, `restricted_engine_archive`, `reject_tampered_blob_wrong_platform_and_unsafe_inventory`, `compose_and_kubernetes_share_commands_images_and_secret_scope`, `offline_configuration_refuses_untrusted_inputs_and_never_overwrites`

## Tâches et exploitation du VPS

- **Unité** · `job-alert`, `job-environment`, `job-health-banner`, `job-run-tracking`, `job-runs`, `job-schedule`, `job-script-outcomes`, `jobs-checkout`, `scheduled-tasks`, `vps-operations`
- **Intégration** · `job-failure-notify`, `job-health`, `job-run`
- **Contrôles Rust** · `schedule_table`, `scheduled_tasks`, `health_failed_late_interrupted`, `all_ten_tasks_have_an_executable_and_a_timeout`, `units_run_current_binary_in_correct_environment`, `twelve_timers_and_no_shell`
