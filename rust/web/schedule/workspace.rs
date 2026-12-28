use super::*;
use axum::extract::Query;
use chrono::Days;
use maud::{Markup, html};
#[derive(Deserialize, Default)]
#[serde(default)]
pub(in crate::web) struct Options {
    equipe: String,
    debut: String,
    fin: String,
    scenarios: String,
    page: String,
    archives: String,
    periode: String,
    brouillon: String,
}
impl Options {
    fn period(&self, today: NaiveDate) -> (NaiveDate, NaiveDate, bool) {
        let range = || -> Option<(NaiveDate, NaiveDate)> {
            let a = if self.debut.is_empty() { today } else { civil(&self.debut).ok()? };
            let b = if self.fin.is_empty() { a.checked_add_days(Days::new(13))? } else { civil(&self.fin).ok()? };
            validate_planning_range(a, b, None).ok()?;
            Some((a, b))
        };
        range().map_or_else(|| (today, today + Days::new(13), true), |(a, b)| (a, b, false))
    }
}
pub(super) fn hhmm(n: i32) -> String {
    format!("{:02}:{:02}", n / 60, n % 60)
}
/// La grille contient exclusivement les personnes ayant un service dans le
/// brouillon. Une seule clé de version protège toutes les cases de la grille.
fn grid(d: &Draft, rows: &[Shift], names: &BTreeMap<String, String>) -> Markup {
    let mut groups = BTreeMap::new();
    for shift in rows {
        let name = names.get(&shift.user_id).map_or("Ancien membre", String::as_str);
        groups
            .entry((name, &shift.user_id))
            .or_insert_with(BTreeMap::new)
            .entry(shift.date)
            .or_insert_with(Vec::new)
            .push(shift);
    }
    let dates = d.start_date.iter_days().take_while(|day| day <= &d.end_date).take(62).collect::<Vec<_>>();
    html! {
        div id="draft-grid"{
            div.calbar{h3{"Brouillon par personne"} button.secondary id="compact-grid" type="button" aria-pressed="false" hidden{"Vue compacte"}}
            form method="post" action="/planning-equipe"{
                input type="hidden" name="draftId" value=(&d.id);
                input type="hidden" name="version" value=(d.version);
                input type="hidden" name="action" value="edit";
                div.scroll tabindex="0" role="region" aria-label="Services du brouillon"{
                    table.cal{
                        thead{tr{th scope="col"{"Collaborateur"} @for date in &dates{th scope="col"{(date.format("%d/%m"))}}}}
                        tbody{@for ((name,_),mut days) in groups{
                            tr{th scope="row"{(name)}
                            @for date in &dates{
                                td{@if let Some(mut shifts)=days.remove(date){
                                    @let shifts={shifts.sort_by_key(|s|s.start_minute);shifts};
                                    @for s in shifts{
                                        @let span=format!("{} – {}{}",hhmm(s.start_minute),hhmm(s.end_minute),if s.end_day_offset==1{" +1"}else{""});
                                        button.secondary type="submit" name="shiftId" value=(&s.id) data-draft-shift=(&s.id)
                                            disabled[d.protected(&s.id)]
                                            aria-label={(name)" · "(date.format("%d/%m"))" · "(&s.slot_code)" · "(&s.position_code)" · "(&span)}{
                                            strong{(&s.slot_code)} span{(&s.position_code)} small{(span)}
                                        }
                                    }
                                }@else{"·"}}
                            }}
                        }}
                    }
                }
            }
        }
    }
}

fn table(
    mut rows: Vec<Shift>,
    names: &BTreeMap<String, String>,
    revs: &[Revision],
    current: Option<&current::Current>,
    editor: Option<&Draft>,
) -> Markup {
    if rows.is_empty() {
        return html! {p{"Aucun service à afficher sur cette période."}};
    }
    rows.sort_by(|a, b| (a.date, a.start_minute, &a.user_id).cmp(&(b.date, b.start_minute, &b.user_id)));
    html! {div.scroll{table.services{
        thead{tr{th{"Jour"}th{"Collaborateur"}th{"Créneau"}th{"Poste"}th{"Horaires"}th{"Pause"}@if editor.is_some(){th{"Actions"}}}}
        tbody{@for s in &rows{
            @let rules=current.and_then(|c|c.rules(s)).unwrap_or(revs);
            @let settings=settings_at(rules,s.date).ok();
            @let slot=settings.and_then(|v|v.slots.iter().find(|p|p.code==s.slot_code));
            @let position=settings.and_then(|v|v.positions.iter().find(|p|p.code==s.position_code));
            tr{
                td{(pages::date_fr(&s.date.to_string()))}
                td{(names.get(&s.user_id).map_or("Ancien membre",String::as_str))}
                td{(slot.map_or(&s.slot_code,|p|&p.label))}
                td{(position.map_or(&s.position_code,|p|&p.label))}
                td{(hhmm(s.start_minute))" – "(hhmm(s.end_minute)) @if s.end_day_offset==1{" +1"}" · "(&s.time_zone)}
                td{(s.break_minutes)" min"@for b in s.planned_breaks.iter().flatten(){br;(hhmm(b.start_minute)) @if b.day_offset==1{" +1"}" · "(b.duration_minutes)" min"}}
                @if let Some(d)=editor{td{(edit::controls(d,&s.id))}}
            }
        }}
    }}}
}
async fn drafts(
    tx: &mut PgConnection,
    u: &User,
    team: &str,
    start: NaiveDate,
    end: NaiveDate,
    q: &Options,
    enabled: bool,
) -> Result<Markup> {
    let page = q.page.parse::<i64>().unwrap_or(1).clamp(1, 10000);
    let status = if q.archives == "1" { "ARCHIVED" } else { "DRAFT" };
    let search = q.scenarios.trim().chars().take(100).collect::<String>();
    let rows=sqlx::query(r#"SELECT id,version,coalesce(name,'') AS name,"startDate","endDate",("settingsSnapshot" ? 'todayAdjustment') AS today
        FROM "TeamPlanningDraft" WHERE "organizationId"=$1 AND "teamId"=$2 AND status::text=$3
        AND ($4='' OR position(lower($4) in lower(coalesce(name,'')))>0 OR position($4 in "startDate")>0 OR position($4 in "endDate")>0)
        AND (NOT $5 OR ("startDate"<=$7 AND "endDate">=$6))
        ORDER BY (id=$8) DESC,"updatedAt" DESC,id LIMIT 11 OFFSET $9"#)
      .bind(&u.org).bind(team).bind(status).bind(&search).bind(q.periode=="1").bind(start.to_string()).bind(end.to_string()).bind(&q.brouillon).bind((page-1)*10).fetch_all(&mut *tx).await?;
    let link = |page: i64| {
        let extra = url::form_urlencoded::Serializer::new(String::new())
            .extend_pairs([
                ("scenarios", &search),
                ("page", &page.to_string()),
                ("archives", &q.archives),
                ("periode", &q.periode),
            ])
            .finish();
        format!("{}&{extra}", route(team, start, end, ""))
    };
    Ok(html! {
        section.scenario-search id="scenarios" aria-label="Retrouver les scénarios"{
            h2{"Tous les scénarios"}
            form method="get" action="/planning-equipe"{
                input type="hidden" name="equipe" value=(team);
                input type="hidden" name="debut" value=(start.to_string());
                input type="hidden" name="fin" value=(end.to_string());
                label{"Rechercher un nom ou une date" input type="search" name="scenarios" maxlength="100" placeholder="Scénario, YYYY-MM-DD…" value=(&search);}
                label{"État" select name="archives"{option value="0" selected[q.archives!="1"]{"En préparation"}option value="1" selected[q.archives=="1"]{"Archivés"}}}
                label{input type="checkbox" name="periode" value="1" checked[q.periode=="1"];" Uniquement la période affichée"}
                button.secondary{"Rechercher"}
            }
            p.meta{"Page "(page)" · dix scénarios par page. Les scénarios archivés conservent tous leurs services."}
            @if rows.is_empty(){div.empty-mail{(crate::web::icons::icon("EmptyTray"))h2{"Aucun scénario correspondant"}p{"Changez les filtres ou préparez une nouvelle période."}}}
            @for r in rows.iter().take(10){
               @let id=r.try_get::<&str,_>("id")?;
               @let a=civil(r.try_get("startDate")?)?;
               @let b=civil(r.try_get("endDate")?)?;
               @let name=r.try_get::<&str,_>("name")?;
               @let version=r.try_get::<i32,_>("version")?;
               details open[id==q.brouillon]{
                  summary{@if name.is_empty(){"Sans nom"}@else{(name)}" · "(pages::date_fr(&a.to_string()))" – "(pages::date_fr(&b.to_string()))" · v"(version)}
                  @if status=="DRAFT"{p{a href=(route(team,a,b,id)){"Voir les services"}}}
                  form method="post" action="/planning-equipe"{
                    input type="hidden" name="teamId" value=(team);
                    input type="hidden" name="draftId" value=(id);
                    input type="hidden" name="version" value=(version);
                    label{"Nom du scénario" input name="name" maxlength="100" value=(name);}
                    button.secondary name="action" value="rename"{"Renommer"}
                    @if status=="ARCHIVED"{button name="action" value="restore"{"Restaurer"}}
                    @else{
                        button.secondary name="action" value="archive"{"Archiver"}
                        @if enabled{button name="action" value="simulate"{"Simuler avant publication"}}
                    }
                  }
               }
            }
            nav aria-label="Pages de scénarios"{
                @if page>1{a href=(link(page-1)){"Page précédente"}}
                @if rows.len()>10{a href=(link(page+1)){"Page suivante"}}
            }
        }
    })
}
pub(in crate::web) async fn page(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Query(q): Query<Options>,
) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let mut tx = readonly(&app.config.pool).await?;
    let teams = db::teams(&mut tx, &u, None, true).await?;
    let Some(team) = teams
        .iter()
        .find(|t| t.id == q.equipe)
        .or_else(|| teams.iter().find(|t| Some(&t.id) == u.team.as_ref()))
        .or_else(|| teams.first())
    else {
        return Ok(pages::layout(
            "Planning d’équipe",
            html! {h1{"Planning d’équipe"}p{"Aucun planning ne vous est attribué."}},
            true,
        ));
    };
    let id = team.id.as_str();
    let today = Utc::now().with_timezone(&u.zone).date_naive();
    let (a, b, invalid_range) = q.period(today);
    let (revs, features, published) = published_window(&mut tx, &u, team, a, b).await?;
    let enabled = features.get("team_planning") == Some(&true);
    let version = db::head(&revs);
    let mut selected = None;
    let mut services = Vec::new();
    if team.manage && !q.brouillon.is_empty() {
        let value=sqlx::query_scalar::<_,Value>(r#"SELECT to_jsonb(d) FROM "TeamPlanningDraft" d WHERE d.id=$1 AND d."organizationId"=$2 AND d."teamId"=$3 AND d.status='DRAFT'"#)
          .bind(&q.brouillon).bind(&u.org).bind(id).fetch_optional(&mut *tx).await?;
        if let Some(v) = value {
            let d: Draft = serde_json::from_value(v).map_err(|_| stale())?;
            services = shifts(&mut tx, &u.org, id, d.start_date, d.end_date, Some(&d.id))
                .await?
                .into_iter()
                .map(|r| r.shift)
                .collect();
            selected = Some(d)
        }
    }
    let users = published
        .iter()
        .chain(services.iter())
        .map(|s| &s.user_id)
        .collect::<BTreeSet<_>>()
        .into_iter()
        .cloned()
        .collect::<Vec<_>>();
    let names=sqlx::query_as::<_,(String,String)>(r#"SELECT id,coalesce("displayName",concat_ws(' ',"firstName","lastName")) FROM "User" WHERE "organizationId"=$1 AND id=ANY($2)"#)
       .bind(&u.org).bind(users).fetch_all(&mut *tx).await?.into_iter().collect::<BTreeMap<_,_>>();
    let list = if team.manage { Some(drafts(&mut tx, &u, id, a, b, &q, enabled).await?) } else { None };
    let mut current = current::Current::load(&mut tx, &u, team, a, b, &revs, &published).await?;
    tx.commit().await?;
    let diagnostics = current.simulation().await?;
    Ok(pages::layout(
        "Planning d’équipe",
        html! {
            h1{"Planning d’équipe"}
            p{"Horaires publiés, cycles et continuité d’activité réunis au même endroit."}
            @if team.manage{
                a.schedule-setup href=(format!("/admin/equipes/{id}/organisation")){"Organisation de l’équipe"}
            }
            @if invalid_range{p.error role="alert"{"Choisissez une période de 1 à 62 jours. Les deux prochaines semaines sont affichées."}}
            section.schedule-period{
                form.calfilters id="planning-period" method="get" action="/planning-equipe"{
                    label{"Équipe" select name="equipe"{@for t in &teams{option value=(&t.id) selected[t.id==id]{(&t.name)}}}}
                    label{"Du" input type="date" name="debut" value=(a.to_string()) required;}
                    label{"Au" input type="date" name="fin" value=(b.to_string()) required;}
                    button{"Afficher"}
                }
            }
            nav.schedule-links aria-label="Opérations d’équipe"{
                @if team.manage{a href=(format!("/admin/equipes/{id}/rotations")){"Groupes de rotation"}}
                a href="/calendrier"{"Calendrier et absences"}
                @if features.get("shift_handovers")==Some(&true){a href=(format!("/releve?teamId={id}&date={a}")){"Cahier de relève"}}
                a href=(format!("/planning-equipe/echanges?equipe={id}&debut={a}&fin={b}")){"Échanges et remplacements"}
                @if team.manage&&features.get("shift_equity")==Some(&true){a href=(format!("/planning-equipe/equite?equipe={id}&debut={a}&fin={b}")){"Équité de répartition"}}
                @if features.get("attendance")==Some(&true){
                    a href=(format!("/pointage?teamId={id}")){"Badgeuse"}
                    @if team.manage{a href=(format!("/equipe-maintenant?teamId={id}")){"Suivi d’équipe"}}
                }
            }
            section.published-schedule aria-label="Planning publié"{
                h2{(if team.view{"Planning publié de l’équipe"}else{"Mes horaires publiés"})}
                p{"Une nuit est rattachée au jour où elle commence. Les horaires suivent le fuseau indiqué dans l’organisation de l’équipe."}
                @if !current.covered{div.no-schedule{(icons::icon("EmptyTray"))h3{"Aucun créneau publié sur cette période"}
                    p{"Les brouillons deviennent visibles à l’équipe après publication."}}}
                @else{(table(published,&names,&revs,Some(&current),None))}
            }
            @if team.manage{
                @if let Some(result)=diagnostics{details{summary{"Couverture du planning publié"}(publish::issues(&result))(publish::coverage(&result))}}
                @if enabled{
                    section.prepare-schedule{
                        h2{"Préparer la prochaine période"}
                        @if version==0{
                            div.info-panel{(icons::icon("Info"))div{"Définissez d’abord les horaires et les besoins dans " a href=(format!("/admin/equipes/{id}/organisation")){"l’organisation de l’équipe"}"."}}
                        }
                        @else{
                        form method="post" action="/planning-equipe"{
                            input type="hidden" name="teamId" value=(id);
                            input type="hidden" name="configVersion" value=(version);
                            label{"Début du brouillon" input type="date" name="startDate" required min=((today+Days::new(1)).to_string()) value=(a.max(today+Days::new(1)).to_string());}
                            label{"Fin du brouillon" input type="date" name="endDate" required min=((today+Days::new(1)).to_string()) value=(b.max(today+Days::new(1)).to_string());}
                            label{"Nom du nouveau scénario" input name="name" maxlength="100" placeholder="Facultatif";}
                            button name="action" value="generate"{"Générer un brouillon"}
                            button.secondary name="action" value="copy"{"Reprendre le planning publié"}
                            button.secondary name="action" value="today"{"Ajuster les services à venir aujourd’hui"}
                        }
                        }
                        p.meta{"Le bureau suit les demi-journées individuelles ; les cycles suivent les affectations datées. La reprise du publié conserve les ajustements déjà faits sur une période entièrement publiée. Aucun horaire passé n’est réécrit."}
                    }
                }@else{p{"La préparation de nouveaux plannings est désactivée."}}
                @if let Some(d)=selected{
                    section id="scenario"{h2{"Services du scénario"}
                      @if d.settings_snapshot.today_adjustment.is_some(){p{"Les services déjà commencés sont conservés."}}
                      @if enabled{
                        @if !services.is_empty(){(grid(&d,&services,&names))}
                        (edit::controls(&d,""))
                      }
                      (table(services,&names,&d.settings_snapshot.revisions,None,enabled.then_some(&d)))
                    }
                }
                @if let Some(body)=list{(body)}
            }
        },
        true,
    ))
}

async fn published_window(
    tx: &mut PgConnection,
    u: &User,
    team: &db::Team,
    a: NaiveDate,
    b: NaiveDate,
) -> Result<(Vec<Revision>, crate::features::Flags, Vec<Shift>)> {
    let id = team.id.as_str();
    let revs = db::revisions(tx, &u.org, id).await?;
    let features = store::team_features(tx, &u.org, id).await?.enabled;
    let published = impact::shifts(tx, &u.org, None, Some(id), a, b)
        .await?
        .into_iter()
        .filter(|s| s.user_id == u.id || team.sees(s.date))
        .collect::<Vec<_>>();
    Ok((revs, features, published))
}
pub(in crate::web) async fn measure(
    pool: &sqlx::PgPool,
    u: &User,
    id: &str,
    a: NaiveDate,
    b: NaiveDate,
) -> Result<usize> {
    let mut tx = readonly(pool).await?;
    let team = db::require(&mut tx, u, id, true).await?;
    let (revs, _, published) = published_window(&mut tx, u, &team, a, b).await?;
    let mut current = current::Current::load(&mut tx, u, &team, a, b, &revs, &published).await?;
    tx.commit().await?;
    current.simulation().await?;
    Ok(published.len())
}
