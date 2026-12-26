use super::*;
use equitypage::{Data, Summary};
fn explanation(context: &Context, item: &Service, id: &str) -> Result<ReplacementExplanation> {
    let candidate = context.members.get(id).ok_or_else(missing)?.clone();
    let assignments = context.assignments.iter().filter(|s| s.user_id == id).cloned().collect();
    explain_shift_replacement(&ExplainShiftReplacementInput {
        shift: item.exchange(),
        candidate,
        assignments,
        rules: context.rules.clone(),
        now: Utc::now().timestamp_millis(),
        excluded_shift_ids: vec![],
        change_notice: true,
    })
    .map_err(domain)
}
pub(super) async fn apply(tx: &mut PgConnection, u: &User, f: &Fields) -> Result<Response> {
    let team = f.text("teamId", 128, true)?;
    let id = f.text("shiftId", 128, true)?;
    let to = f.text("candidateId", 128, true)?;
    let v = version(f, "version")?;
    let list = locked(tx, &u.org, team, &[id], &[to], Some(u)).await?;
    db::require(tx, u, team, true).await?;
    feature(tx, &u.org, team).await?;
    let item = &list[id];
    let from = &item.shift().user_id;
    if item.stored.version != v {
        return Err(shifted());
    }
    if from == to {
        return Err(invalid("same_replacement", "Cette personne assure déjà ce service."));
    }
    if from == &u.id || to == u.id {
        return Err(Problem::denied("Un autre responsable doit décider de votre remplacement."));
    }
    let ctx = Context::load(tx, &u.org, item, None, &[to]).await?;
    let result = explanation(&ctx, item, to)?;
    eligible(result.eligible, &result.issues)?;
    let mut data = json!({"fromUserId":from,"toUserId":to,"version":v+1});
    exception(&mut data, &result.issues, f)?;
    move_service(tx, &u.org, item, to).await?;
    data["invalidatedSwaps"] = json!(decisions::related(tx, u, team, &[id], None, false).await?);
    audit(tx, &u.org, Some(&u.id), "planning.replacement", "team_planning", id, data).await?;
    inform(tx, &u.org, &[from, to], (id, v + 1), "planning_replacement", "Une affectation de planning a changé", team)
        .await?;
    Ok(back(team))
}
struct Proposal {
    person: String,
    name: String,
    result: ReplacementExplanation,
    history: Option<Summary>,
}
impl Proposal {
    fn burden(&self) -> f64 {
        self.history
            .as_ref()
            .and_then(|h| Some(h.burden.nights_per_100_hours? + h.burden.weekends_per_100_hours?))
            .unwrap_or(f64::INFINITY)
    }
    fn load(&self) -> f64 {
        self.history.as_ref().and_then(|h| h.burden.load_ratio).unwrap_or(f64::INFINITY)
    }
}
pub(super) async fn preview(pool: &PgPool, u: &User, f: &Fields) -> Result<Response> {
    let team = f.text("teamId", 128, true)?;
    let id = f.text("shiftId", 128, true)?;
    let suggest = f.get("action") == "suggest";
    let mut tx = readonly(pool).await?;
    db::require(&mut tx, u, team, true).await?;
    feature(&mut tx, &u.org, team).await?;
    let item = services(&mut tx, &u.org, team, &[id], false).await?.remove(id).ok_or_else(missing)?;
    if !item.active || !item.published {
        return Err(shifted());
    }
    let s = item.shift();
    let mut people = views::people(&mut tx, &u.org, team, s.date, s.date).await?;
    if suggest {
        people.retain(|(p, _)| p != &s.user_id)
    } else {
        let candidate = f.text("candidateId", 128, true)?;
        people.retain(|(p, _)| p == candidate);
        if people.is_empty() {
            return Err(missing());
        }
    }
    if people.len() > 300 {
        return Err(invalid(
            "too_many_candidates",
            "Choisissez une personne dans la liste pour simuler son remplacement.",
        ));
    }
    let ids = people.iter().map(|(p, _)| p.as_str()).collect::<Vec<_>>();
    let ctx = Context::load(&mut tx, &u.org, &item, None, &ids).await?;
    let start = s.date.checked_sub_days(Days::new(90)).ok_or_else(large)?;
    let history =
        if suggest && store::team_features(&mut tx, &u.org, team).await?.enabled.get("shift_equity") == Some(&true) {
            Some(Data::load(&mut tx, u, team, start, s.date).await?)
        } else {
            None
        };
    tx.commit().await?;
    let with_history = history.is_some();
    let title = views::label(&item);
    let version = item.stored.version;
    let owner = s.user_id.clone();
    let day = s.date;
    let results = tokio::task::spawn_blocking(move || -> Result<Vec<Proposal>> {
        let mut history = history
            .map(Data::summaries)
            .transpose()?
            .unwrap_or_default()
            .into_iter()
            .map(|h| (h.row.user_id.clone(), h))
            .collect::<BTreeMap<_, _>>();
        let mut proposals = vec![];
        for (person, name) in people {
            let result = explanation(&ctx, &item, &person)?;
            proposals.push(Proposal { history: history.remove(&person), name, person, result })
        }
        proposals.sort_by(|a, b| {
            b.result
                .eligible
                .cmp(&a.result.eligible)
                .then_with(|| a.result.issues.len().cmp(&b.result.issues.len()))
                .then_with(|| a.burden().total_cmp(&b.burden()))
                .then_with(|| a.load().total_cmp(&b.load()))
                .then_with(|| a.result.week_minutes_after.cmp(&b.result.week_minutes_after))
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        Ok(proposals)
    })
    .await
    .map_err(|_| Problem::internal())??;
    Ok(pages::layout(
        "Remplacement",
        html! {
            a href=(route_for(team)){"Retour aux échanges"}h1{"Remplacer un service"}p{(title)}
            @if with_history{p{"Historique du "(pages::date_fr(&start.to_string()))" au "(pages::date_fr(&day.to_string()))"."}}
            @if results.is_empty(){p{"Aucun remplaçant dans cette équipe."}}
            @for p in results{
                section{h2{(&p.name)}
                    p{@if p.result.eligible{"Disponible"}@else{"Indisponible"}" · "(p.result.week_minutes_after/60)" h "(format!("{:02}",p.result.week_minutes_after%60))" prévues sur la semaine"}
                    @if let Some(h)=p.history{p{(h.row.nights)" nuits · "(h.row.weekends)" week-ends"@if let Some(r)=h.burden.load_ratio{" · charge "(format!("{:.1}",r*100.))" %"}}}
                    @for i in &p.result.issues{p{(&i.message)}}
                    @if p.result.eligible && p.person!=owner{
                        @if u.id==owner||u.id==p.person{p{"Un autre responsable doit valider ce remplacement."}}
                        @else{form method="post" action=(PATH){
                            input type="hidden" name="teamId" value=(team);
                            input type="hidden" name="shiftId" value=(id);
                            input type="hidden" name="version" value=(version);
                            input type="hidden" name="candidateId" value=(&p.person);
                            @if p.result.issues.iter().any(|i|i.level==Some(Level::Warn)){label{"Motif d’acceptation des avertissements" textarea name="exceptionReason" minlength="10" maxlength="1000" required{}}}
                            button name="action" value="replace"{"Confirmer le remplacement"}
                        }}
                    }
                }
            }
        },
        true,
    ))
}
