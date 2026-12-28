use super::*;
use sqlx::Row;
pub(super) fn preview(a: &Allocation, d: &Distribution) -> Markup {
    let eligible = d.targets.iter().filter(|t| t.eligible).count();
    html! {
        h2{"Aperçu de la dotation"}p{(&d.label)" · exercice "(a.year)" · effet au "(&d.date)}
        p{(eligible)" personne(s) × "(a.qty)" j = "(a.qty*eligible as f64)" j à créditer"}
        p{(&a.reason)}
        ul{@for t in &d.targets{li{(&t.name) @if !t.eligible{" · compte gelé ou verrouillé, ignoré"}}}}
        @if eligible>0{form method="post" action=(PATH){
            input type="hidden" name="clientRequestId" value=(&a.request);
            input type="hidden" name="previewHash" value=(&d.hash);
            input type="hidden" name="leaveTypeId" value=(&a.lt);
            input type="hidden" name="year" value=(a.year);
            input type="hidden" name="quantity" value=(a.qty);
            input type="hidden" name="effectiveDate" value=(&d.date);
            input type="hidden" name="reason" value=(&a.reason);
            @if let Some(id)=&a.team{input type="hidden" name="teamId" value=(id);}
            @for id in &a.users{input type="hidden" name="userIds" value=(id);}
            button name="action" value="allocate"{"Confirmer l’allocation"}
        }}
    }
}
#[derive(serde::Deserialize)]
pub(in crate::web) struct Selection {
    u: Option<String>,
}
fn common(
    types: &[(String, String, bool)],
    period: crate::period::Period,
    day: NaiveDate,
    scope: Option<Markup>,
) -> Markup {
    let year = period.year(day);
    let single = scope.is_none();
    html! {
        input type="hidden" name="clientRequestId" value=(Uuid::new_v4());
        label{"Type" select name="leaveTypeId" required{@for (id,name,debit) in types{option value=(id){(name)@if !single && !debit{" (hors solde)"}}}}}
        label{"Exercice (année de début)"
            @if single{
                input type="number" min="2000" max="2100" name="year" required value=(year);
            }@else{
                select name="year" id="allocation-year" required{
                    @for y in year-1..=year+1{
                        @if let Ok((start,end))=period.bounds(y){
                            option value=(y) selected[y==year] data-start=(start) data-limit=(day.clamp(start,end)){(y)}
                        }
                    }
                }
            }
        }
        label{(if single{"Date d’effet"}else{"Date d’attribution"})
            input type="date" id=[(!single).then_some("allocation-date")] name="effectiveDate" required[single] value=(day);
            @if !single{small id="allocation-future" hidden{"Exercice futur : le début de période est accepté pour le préfinancer."}}
        }
        @if let Some(select)=scope{(select)}
        label{(if single{"Jours"}else{"Jours / personne"}) input type="number" placeholder="Ex. 25 ou 2,5" name="quantity" step="0.5" min=[(!single).then_some("0.5")] max=[(!single).then_some("366")] required;}
        label{"Justification " span.required aria-hidden="true"{"*"}
            @if single{textarea rows="1" name="reason" placeholder="Ex. Allocation CP, RTT mensuels, prime d’ancienneté…" minlength="3" maxlength="500" required{}}
            @else{input name="reason" placeholder=(format!("Ex. Allocation CP {year}, RTT mensuels, prime d’ancienneté…")) minlength="3" maxlength="500" required;}
        }
    }
}
pub(in crate::web) async fn page(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Query(q): Query<Selection>,
) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let c = &app.config;
    let p = acl::permissions(c, &u).await?;
    if !p.contains("balance.adjust") && !p.contains("balance.allocate") {
        return Err(Problem::denied("Accès réservé à la gestion des soldes."));
    }
    let today = Utc::now().with_timezone(&u.zone).date_naive();
    let period = crate::period::Period::parse(&u.settings);
    let year = period.year(today);
    let (from, to) = period.bounds(year).map_err(planstore::domain)?;
    let people=sqlx::query(r#"SELECT a.id,coalesce(nullif(a."displayName",''),concat_ws(' ',a."firstName",a."lastName")) AS name,t.name AS team,
        a."avatarColor" AS color,a."avatarEmoji" AS value,a."avatarZoom",a."avatarOffsetX",a."avatarOffsetY",
        CASE WHEN a."avatarImage" IS NULL THEN 'EMOJI' ELSE 'IMAGE' END AS kind FROM "User" a
        LEFT JOIN "Team" t ON a."primaryTeamId"=t.id AND t."organizationId"=a."organizationId"
        WHERE a."organizationId"=$1 AND a.status='ACTIVE' AND a."deletedAt" IS NULL ORDER BY a."firstName",a."lastName",a.id"#)
        .bind(&u.org).fetch_all(&c.pool).await?;
    let users = people
        .iter()
        .map(|row| {
            Ok((
                row.try_get::<String, _>("id")?,
                row.try_get::<String, _>("name")?,
                row.try_get::<Option<String>, _>("team")?,
            ))
        })
        .collect::<Result<Vec<_>>>()?;
    let types=sqlx::query_as::<_,(String,String,bool)>(r#"SELECT id,label,"requiresBalance" FROM "LeaveType" WHERE "organizationId"=$1 AND active ORDER BY "requiresBalance" DESC,"sortOrder",label"#)
        .bind(&u.org).fetch_all(&c.pool).await?;
    let teams = sqlx::query_as::<_, (String, String)>(
        r#"SELECT id,name FROM "Team" WHERE "organizationId"=$1 AND active ORDER BY name"#,
    )
    .bind(&u.org)
    .fetch_all(&c.pool)
    .await?;
    let selected = users.iter().find(|r| Some(&r.0) == q.u.as_ref());
    let mut balances = vec![];
    let mut history = vec![];
    if let Some((id, _, _)) = selected {
        balances = api::balances_for(c, &u, id, from).await?;
        history=sqlx::query_as::<_,(String,String,String,f64,Option<String>)>(r#"SELECT x."effectiveDate",t.label,x.type::text,x.quantity::float8,x.reason
            FROM "LeaveBalanceTransaction" x JOIN "LeaveBalanceAccount" a ON a.id=x."accountId"
            JOIN "User" p ON p.id=a."userId" AND p."organizationId"=$1 JOIN "LeaveType" t ON t.id=a."leaveTypeId" AND t."organizationId"=$1
            WHERE a."userId"=$2 ORDER BY x."createdAt" DESC,x.id DESC LIMIT 40"#).bind(&u.org).bind(id).fetch_all(&c.pool).await?;
    }
    Ok(pages::layout(
        "Soldes",
        html! {
            (crate::web::pages::back_to_admin())h1{"Soldes"}
            p{"Comptes par collaborateur, grand livre immuable, ajustements justifiés."}
            p.ledger-period{"Exercice " time datetime=(year){(year)}" : "
                time datetime=(from){(from.format("%d/%m/%Y"))}" → " time datetime=(to){(to.format("%d/%m/%Y"))}
                ". Soldes indicatifs selon les règles paramétrées."
            }
            @if p.contains("balance.allocate"){
                details.allocation-bulk open[selected.is_none()]{
                    summary{span.allocation-icon aria-hidden="true"{(icons::icon("Wallet"))}span{"Allocation groupée" small{"Créditez plusieurs personnes, une équipe ou tous les collaborateurs actifs en une seule opération."}}}
                    form method="post" action=(PATH){
                        @let scope=html!{
                            label{"Périmètre" select name="teamId" id="allocation-target"{option value=""{"Tous les actifs ("(users.len())")"}
                                option value="selection"{"Choisir plusieurs personnes"}@for (id,name) in &teams{option value=(id){(name)}}}}
                        };
                        (common(&types,period,today,Some(scope)))
                        fieldset id="allocation-users"{
                            legend{"Bénéficiaires · " output id="allocation-count"{"0"}" sélectionné(s)"}
                            label{"Rechercher une personne ou une équipe" input type="search" id="allocation-search";}
                            button.secondary type="button" id="allocation-all"{"Tout sélectionner dans les résultats"}
                            button.secondary type="button" id="allocation-none"{"Tout désélectionner"}
                            div{@for (id,name,team) in &users{label{input type="checkbox" name="userIds" value=(id);(name) @if let Some(team)=team{" · "(team)}}}}
                        }
                        div.allocation-actions{
                            p{(icons::icon("Users"))"Une même soumission rejouée n’alloue rien de plus ; un exercice clos ou en clôture est refusé."}
                            div{button.secondary name="action" value="preview"{"Prévisualiser"}
                                button type="button" disabled title="Prévisualisez la dotation pour la confirmer"{"Confirmer l’allocation"}}
                        }
                    }
                }
            }
            div.ledger-grid{
            aside.ledger-picker{
            form method="get" action=(PATH){
                label{"Consulter un compte" select name="u" required{option value=""{"Sélectionner"}@for (id,name,team) in &users{
                    option value=(id) selected[Some(id)==q.u.as_ref()]{(name)@if let Some(team)=team{" · "(team)}}
                }}}button{"Consulter"}
            }
            nav.accounts aria-label="Comptes des collaborateurs"{
                @for ((id,name,team),row) in users.iter().zip(&people){
                    a href=(format!("{PATH}?u={}",clocking::url_encode(id))) aria-current=[(Some(id)==q.u.as_ref()).then_some("page")]{
                        (profile::menu_portrait(row)?) div{(name) small{(team.as_deref().unwrap_or("—"))}}
                    }
                }
            }
            }
            div.ledger-content{
            @if let Some((id,name,_))=selected{
                h2{(name)}
                @if balances.is_empty(){p{"Aucun solde sur cet exercice."}}@else{
                    table{thead{tr{th{"Type"}th{"Acquis"}th{"Ajustés"}th{"Réservés"}th{"Consommés"}th{"Disponibles"}}}
                        tbody{@for b in balances{tr{td{(b.leave_type.label)}td{(b.summary.entitled)}td{(b.summary.adjusted)}td{(b.summary.reserved)}td{(b.summary.consumed)}td{(b.summary.available)}}}}}
                }
                @if p.contains("balance.adjust"){
                    details{summary{"Corriger un solde"}form.form method="post" action=(PATH){
                        input type="hidden" name="userId" value=(id);
                        (common(&types,period,today,None))
                        label{input type="checkbox" name="allowProtectedPeriod";"Confirmer une correction exceptionnelle sur un solde gelé"}
                        button name="action" value="adjust"{"Inscrire la correction"}
                    }}
                }
                h2{"Dernières opérations"}
                table{thead{tr{th{"Date"}th{"Type"}th{"Opération"}th{"Jours"}th{"Justification"}}}
                    tbody{@for (date,label,kind,qty,reason) in history{tr{td{(date)}td{(label)}td{(kind)}td{(qty)}td{(reason.unwrap_or_default())}}}}}
            }@else{p{"Sélectionnez un collaborateur pour consulter ses comptes et son grand livre."}}
            }
            }
        },
        true,
    ))
}
