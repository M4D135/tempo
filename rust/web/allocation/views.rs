use super::*;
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
            button name="action" value="allocate"{"Confirmer la dotation"}
        }}
    }
}
#[derive(serde::Deserialize)]
pub(in crate::web) struct Selection {
    u: Option<String>,
}
fn common(types: &[(String, String)], year: i32, day: NaiveDate, single: bool) -> Markup {
    html! {
        input type="hidden" name="clientRequestId" value=(Uuid::new_v4());
        label{"Type d’absence" select name="leaveTypeId" required{@for (id,name) in types{option value=(id){(name)}}}}
        label{"Année de début d’exercice" input type="number" min="2000" max="2100" name="year" required value=(year);}
        label{"Jours" input type="number" name="quantity" step="0.5" min=[(!single).then_some("0.5")] max=[(!single).then_some("366")] required;}
        label{"Date d’effet" input type="date" name="effectiveDate" required[single] value=[single.then_some(day)];}
        label{"Justification" textarea name="reason" minlength="3" maxlength="500" required{}}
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
    let users=sqlx::query_as::<_,(String,String,Option<String>)>(r#"SELECT a.id,coalesce(nullif(a."displayName",''),concat_ws(' ',a."firstName",a."lastName")),t.name FROM "User" a
        LEFT JOIN "Team" t ON a."primaryTeamId"=t.id AND t."organizationId"=a."organizationId"
        WHERE a."organizationId"=$1 AND a.status='ACTIVE' AND a."deletedAt" IS NULL ORDER BY a."firstName",a."lastName",a.id"#)
        .bind(&u.org).fetch_all(&c.pool).await?;
    let types=sqlx::query_as::<_,(String,String)>(r#"SELECT id,label FROM "LeaveType" WHERE "organizationId"=$1 AND active ORDER BY "requiresBalance" DESC,"sortOrder",label"#)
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
        "Gestion des soldes",
        html! {
            (crate::web::pages::back_to_admin())h1{"Soldes"}
            p{"Comptes par collaborateur, grand livre immuable, ajustements justifiés."}
            p{"Exercice du "(from)" au "(to)}
            @if p.contains("balance.allocate"){
                details{summary{"Dotation collective"}
                    p{"Une date vide reprend la date du jour dans les limites de l’exercice. L’aperçu indique les comptes écartés."}
                    form.form method="post" action=(PATH){
                        (common(&types,year,today,false))
                        label{"Équipe" select name="teamId"{option value=""{"Toutes les équipes"}@for (id,name) in &teams{option value=(id){(name)}}}}
                        details{summary{"Ou choisir des personnes (500 maximum)"}
                           @for (id,name,team) in &users{label{input type="checkbox" name="userIds" value=(id);(name) @if let Some(team)=team{" · "(team)}}}
                        }
                        p{"Sans équipe ni personne sélectionnée, la dotation s’adresse à tous les comptes actifs."}
                        button name="action" value="preview"{"Vérifier les bénéficiaires"}
                    }
                }
            }
            form method="get" action=(PATH){
                label{"Consulter un compte" select name="u" required{option value=""{"Sélectionner"}@for (id,name,team) in &users{
                    option value=(id) selected[Some(id)==q.u.as_ref()]{(name)@if let Some(team)=team{" · "(team)}}
                }}}button{"Consulter"}
            }
            nav.accounts aria-label="Comptes des collaborateurs"{
                @for (id,name,team) in &users{
                    a href=(format!("{PATH}?u={}",clocking::url_encode(id))) aria-current=[(Some(id)==q.u.as_ref()).then_some("page")]{
                        (name) @if let Some(team)=team{small{(team)}}
                    }
                }
            }
            @if let Some((id,name,_))=selected{
                h2{(name)}
                @if balances.is_empty(){p{"Aucun solde sur cet exercice."}}@else{
                    table{thead{tr{th{"Type"}th{"Acquis"}th{"Ajustés"}th{"Réservés"}th{"Consommés"}th{"Disponibles"}}}
                        tbody{@for b in balances{tr{td{(b.leave_type.label)}td{(b.summary.entitled)}td{(b.summary.adjusted)}td{(b.summary.reserved)}td{(b.summary.consumed)}td{(b.summary.available)}}}}}
                }
                @if p.contains("balance.adjust"){
                    details{summary{"Corriger un solde"}form.form method="post" action=(PATH){
                        input type="hidden" name="userId" value=(id);
                        (common(&types,year,today,true))
                        label{input type="checkbox" name="allowProtectedPeriod";"Confirmer une correction exceptionnelle sur un solde gelé"}
                        button name="action" value="adjust"{"Inscrire la correction"}
                    }}
                }
                h2{"Dernières opérations"}
                table{thead{tr{th{"Date"}th{"Type"}th{"Opération"}th{"Jours"}th{"Justification"}}}
                    tbody{@for (date,label,kind,qty,reason) in history{tr{td{(date)}td{(label)}td{(kind)}td{(qty)}td{(reason.unwrap_or_default())}}}}}
            }
        },
        true,
    ))
}
