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
pub(super) fn body(
    b: &Board,
    p: &HashSet<&str>,
    global: bool,
    tab: &str,
    n: usize,
    inbox: Markup,
    daily: Markup,
) -> Markup {
    html! {
        h1{"Pilotage"}
            a href="/calendrier"{"Calendrier équipe"}
        @if b.teams.is_empty(){
            @if n>0{(inbox)}
            h2{"Aucune équipe dans votre périmètre"}
            @if p.contains("team.assign.self"){p{a href="/mes-equipes"{"Mes équipes"}" · "(b.unclaimed)" sans responsable"}}
        }@else{
            p{(if global{"Toutes les équipes".into()}else{format!("{} équipe(s) sous votre responsabilité",b.teams.len())})" · "(b.users.len())" collaborateur(s)"}
            @if let Some((drafts,swaps,corrections))=b.operations{
                div.cards{
                    a href="/planning-equipe"{(drafts)" brouillon(s) de planning"}
                    a href="/planning-equipe/echanges"{(swaps)" échange(s) à valider"}
                    a href="/equipe-maintenant"{(corrections)" correction(s) de pointage"}
                }
            }
            nav aria-label="Vues du pilotage"{
                @for(key,label) in [("decisions","Décisions"),("presences","Présences"),("absences","Absences"),("gerer","Gérer")]{
                    a href={"/pilotage?vue="(key)} aria-current=[(key==tab).then_some("page")]{(label)@if key=="decisions"{" ("(n)")"}}
                }
            }
            @match tab{
                "decisions"=>{h2{"Décisions en attente"}(inbox)(coverage(b,true))}
                "absences"=>{(absences(b))}
                "gerer"=>{(manage(b,p,daily))}
                _=>{(presence(b,p))}
            }
        }
    }
}
