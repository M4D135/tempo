use super::*;
fn half(h: PresenceHalf) -> &'static str {
    match h {
        PresenceHalf::Morning => "matin",
        PresenceHalf::Afternoon => "après-midi",
    }
}
fn name<'a>(b: &'a Board, id: &str) -> &'a str {
    b.teams.iter().find(|t| t.id == id).map_or("Équipe", |t| t.name.as_str())
}
pub(super) fn count(s: &PilotageCoverageHalf) -> Markup {
    html! {td class=[s.below.then_some("low")]{
        @if s.scheduled==0{"Repos"}@else{
            (s.available)" / "(s.scheduled)
            @if s.required>0{" · minimum "(s.required)}
            @if s.tentative>0{" · "(s.tentative)" en attente"}
            @if s.confirmed_below{" · sous le seuil"}@else if s.below{" · à surveiller"}
        }
    }}
}
/// Une demande en attente maintient la présence, mais réduit la couverture projetée.
pub(super) fn today_half<'a>(
    label: &str,
    counts: &PilotageCoverageHalf,
    people: impl Iterator<Item = (&'a str, CalendarPresenceState)>,
) -> Markup {
    use CalendarPresenceState::*;
    let mut present = Vec::new();
    let mut away = Vec::new();
    for (name, state) in people {
        match state {
            Present | Tentative => present.push((name, state == Tentative)),
            Away => away.push(name),
            NotScheduled | OutsideMembership => {}
        }
    }
    let plural = if counts.required > 1 { "s" } else { "" };
    html! {
        div.activity-slot{
            div{
                h4{(label)}
                span.caution[counts.below || !away.is_empty()]{(counts.available+counts.tentative)"/"(counts.scheduled)}
            }
            @if present.is_empty(){
                p{(if counts.scheduled==0{"Repos planifié"}else{"Personne présente"})}
            }@else{
                ul{@for (name,tentative) in present{
                    li.tentative[tentative]{(name)
                        @if tentative{span{"Demande en attente, présence maintenue"}}
                    }
                }}
            }
            @if !away.is_empty(){
                p{strong{(if away.len()>1{"Absents"}else{"Absent"})}" "(away.join(", "))}
            }
            @if counts.below{
                p.caution{"Sous le seuil projeté : "(counts.required)" personne"(plural)" attendue"(plural)"."}
            }
        }
    }
}

fn coverage(b: &Board, risks: bool) -> Markup {
    let rows = b
        .presence
        .team_days
        .iter()
        .filter_map(|t| t.days.first().map(|d| (&t.team_id, d)))
        .filter(|(_, d)| !risks || d.morning.below || d.afternoon.below)
        .collect::<Vec<_>>();
    html! {@if !rows.is_empty(){
        h2{(if risks{"Couverture à risque aujourd’hui"}else{"Couverture d’équipe aujourd’hui"})}
        div.pilot-scroll{table{thead{tr{th{"Équipe"}th{"Matin"}th{"Après-midi"}}}
            tbody{@for(id,d)in rows{tr{th scope="row"{(name(b,id))}(count(&d.morning))(count(&d.afternoon))}}}
        }}
    }}
}
pub(super) fn cell(s: CalendarPresenceState) -> Markup {
    use CalendarPresenceState::*;
    let (class, text, label) = match s {
        Present => ("present", "P", "Présence prévue"),
        Tentative => ("tentative", "?", "Demande en attente"),
        Away => ("away", "A", "Absence confirmée"),
        NotScheduled => ("rest", "–", "Repos"),
        OutsideMembership => ("outside", "·", "Hors rattachement"),
    };
    html! {span class=(class) title=(label) aria-label=(label){(text)}}
}
fn absences(b: &Board) -> Markup {
    html! {
        h2{"Absences par demi-journée"}
        p{"Matin puis après-midi · P présence · A absence · ? demande en attente · – repos · point hors rattachement"}
        div.pilot-scroll tabindex="0" role="region" aria-label="Calendrier des absences"{table.pilot-grid{
            thead{tr{th{"Collaborateur"} @for date in &b.presence.dates{th scope="col"{(crate::calendar::compact_french_date(date))}}}}
            tbody{@for(id,person)in &b.users{
                @if let Some(row)=b.presence.member_halves.get(id){
                    tr{th scope="row"{(person)}@for halves in row{td{(cell(halves.morning))(cell(halves.afternoon))}}}
                }
            }}
        }}
        p{a href="/calendrier?affichage=compact&periode=semaine"{"Ouvrir le calendrier de la semaine"}}
    }
}
fn presence(b: &Board, p: &HashSet<&str>) -> Markup {
    let calendar = p.contains("calendar.view.team") || p.contains("calendar.view.all");
    html! {
        h2{"Présences prévues sur 14 jours"}
        div.pilot-scroll{table{
            thead{tr{th{"Jour"}th{"Présents"}th{"En attente"}th{"Absents"}th{"Effectif prévu"}}}
            tbody{@for d in &b.presence.presence_days{
                tr{th scope="row"{@if calendar{a href={"/calendrier?periode=jour&ancre="(d.date)}{(pages::date_fr(&d.date))}}@else{(pages::date_fr(&d.date))}}
                td{(d.present)" " meter min="0" max=(d.scheduled.max(1)) value=(d.present){(d.present)}} td{(d.tentative)}td{(d.away)}td{(d.scheduled)}}
            }}
        }}
        (coverage(b,false))
        h2{"Créneaux à surveiller"}
        @if b.presence.risk_slots.is_empty(){p{"Aucun défaut de couverture prévu."}}
        @else{ul{@for r in &b.presence.risk_slots{
            li{b{(name(b,&r.team_id))}" · "(pages::date_fr(&r.date))" "(half(r.half))" · "(r.summary.available)" disponible(s) pour "(r.summary.required)" requis"
                @if !r.summary.confirmed_below{" si les demandes sont acceptées"}
            }
        }}}
        @if !b.skills.slots.is_empty(){
            h2{"Compétences critiques"}
            ul{@for r in &b.skills.slots{
                li{b{(&r.skill_name)}" · "(pages::date_fr(&r.date))" "(half(r.half))" · "(r.available)" disponible(s) pour "(r.required)" requis"
                   @if !r.confirmed_below{" si les demandes sont acceptées"}" · "(r.team_ids.iter().map(|id|name(b,id)).collect::<Vec<_>>().join(", "))}
            }}
        }
        @if p.contains("coverage.rule.manage.assigned"){a href="/admin/continuite"{"Gérer les seuils de continuité"}}
    }
}
fn manage(b: &Board, p: &HashSet<&str>, daily: Markup) -> Markup {
    html! {
        h2{"Gérer les équipes"}
        @if p.contains("team.assign.self"){p{a href="/mes-equipes"{"Mes équipes"}" · "(b.unclaimed)" sans responsable"}}
        @if p.contains("request.record.team"){p{a href="/equipe/absences"{"Enregistrer une absence"}}}
        @if p.contains("projection.view.team"){p{a href="/projection-equipe"{"Consulter les projections de congés"}}}
        @if p.contains("calendar.event.manage.team")||p.contains("calendar.event.manage.all"){p{a href="/calendrier/evenements"{"Événements"}}}
        @if p.contains("daily-message.manage.team")||p.contains("daily-message.manage.all"){p{a href="/admin/messages-du-jour"{"Choisir les messages du jour"}}}
        @if admin::allowed(p){p{a href="/admin"{"Administration"}}}
        (daily)
        @if p.contains("team.manage"){ul{@for t in &b.teams{
            li{a href={"/admin/equipes/"(t.id)}{(&t.name)}" · " a href={"/admin/equipes/"(t.id)"/configuration"}{"Configuration"}}
        }}}
    }
}
fn scores(b: &Board, inbox: &validations::Inbox) -> Markup {
    let Some(today) = b.presence.presence_days.first() else { return html! {} };
    let risks = b
        .teams
        .iter()
        .filter(|t| b.presence.risk_slots.iter().any(|slot| slot.team_id == t.id))
        .map(|t| t.name.as_str())
        .collect::<Vec<_>>();
    let days = b.presence.dates.len();
    let plural = |n: usize| if n > 1 { "s" } else { "" };
    let corrections = inbox.adjustments;
    html! {
        div.pilot-scores{
            a href="/pilotage?vue=decisions"{
                (icons::icon("CheckSquare"))span{"Décisions en attente"}
                div{strong.warn[inbox.total>0]{(inbox.total)}span{@if corrections>0{"dont "(corrections)" correction"(plural(corrections))" de solde"}@else{"absences, annulations et raccourcissements"}}}
            }
            div{
                (icons::icon("UsersRound"))span{"Absents aujourd’hui"}
                div{strong{(today.away)"/"(today.scheduled)}span{@if today.tentative>0{(today.tentative)" provisoire"(plural(today.tentative))}@else{"sur votre périmètre"}}}
            }
            a href="/pilotage?vue=presences"{
                (icons::icon("LayoutDashboard"))span{"Couverture à risque"}
                div{strong.warn[!risks.is_empty()]{(risks.len())}span{@if risks.is_empty(){"aucune équipe sous le seuil sur "(days)" jours"}@else{"sur "(days)" jours · "(risks.join(", "))}}}
            }
            a href="/pilotage?vue=absences"{
                (icons::icon("CalendarDays"))span{"Absences à venir"}
                div{strong{(b.users.len())}span{"fenêtre de "(days)" jours"}}
            }
        }
    }
}
pub(super) fn body(
    b: &Board,
    p: &HashSet<&str>,
    global: bool,
    tab: &str,
    today: chrono::NaiveDate,
    inbox: validations::Inbox,
    daily: Markup,
) -> Markup {
    let n = inbox.total;
    let teams = b.teams.len();
    html! {
        h1{"Pilotage"}
        p.pilot-subtitle{
            @if global{"Toutes les équipes"}@else{(teams)" équipe"@if teams>1{"s"}" sous votre responsabilité"}
            " · "(home::long_date(today))
        }
        div.pilot-actions{
            a href="/validations"{(icons::icon("CheckSquare"))"Pré-validations"@if n>0{span{(n.min(9))@if n>9{"+"}}}}
            a href={"/calendrier?mois="(today.format("%Y-%m"))"&affichage=planning&periode=semaine&ancre="(today)}{(icons::icon("CalendarDays"))"Calendrier équipe"}
        }
        @if b.teams.is_empty(){
            @if n>0{(inbox.panel)}
            h2{"Aucune équipe dans votre périmètre"}
            @if p.contains("team.assign.self"){p{a href="/mes-equipes"{"Mes équipes"}" · "(b.unclaimed)" sans responsable"}}
        }@else{
            @if let Some((drafts,swaps,corrections))=b.operations{
                div.pilot-ops{
                    @for (href,glyph,title,hint,count) in [
                        ("/planning-equipe","CalendarClock","Planning & couverture","Horaires publiés, postes et alertes",drafts),
                        ("/planning-equipe/echanges","ArrowLeftRight","Échanges & remplacements","Trouver une personne disponible",swaps),
                        ("/equipe-maintenant","Clock3","Suivi d’équipe","En service, en pause et points à vérifier",corrections)
                    ]{
                        a href=(href){strong{(icons::icon(glyph))(title)@if count>0{" · "(count)}}(hint)}
                    }
                }
            }
            (scores(b,&inbox))
            nav.pilot-tabs aria-label="Vues du pilotage"{
                @for(key,label,emoji) in [("decisions","Décisions","⚡"),("presences","Présences","📈"),("absences","Absences","🏖️"),("gerer","Gérer","🎮")]{
                    a href={"/pilotage?vue="(key)} aria-current=[(key==tab).then_some("page")]{span aria-hidden="true"{(emoji)}
                        (label)
                        @let count=match key{"decisions"=>n,"absences"=>b.users.len(),_=>0};
                        @if count>0{span.tab-count{@if count>9{"9+"}@else{(count)}}}}
                }
            }
            @match tab{
                "decisions"=>{
                    div.pilot-decisions{
                        h2.pilot-inbox{"Décisions en attente"}
                        (inbox.panel)
                    }
                    (coverage(b,true))
                }
                "absences"=>{(absences(b))}
                "gerer"=>{(manage(b,p,daily))}
                _=>{(presence(b,p))}
            }
        }
    }
}
