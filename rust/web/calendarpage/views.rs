use super::*;
use crate::{
    agenda::{Cell, Count, Member},
    presence::CalendarPresenceState as Presence,
};
use chrono::Datelike;
use std::collections::HashMap;
const WEEKDAYS: [&str; 7] = ["Lun", "Mar", "Mer", "Jeu", "Ven", "Sam", "Dim"];
fn weekday(d: NaiveDate) -> &'static str {
    WEEKDAYS[d.weekday().num_days_from_monday() as usize]
}
fn tone(cell: Cell) -> &'static str {
    match cell.state {
        Presence::OutsideMembership => "outside",
        Presence::Present => "present",
        Presence::Away => "away",
        Presence::Tentative => "tentative",
        Presence::NotScheduled if cell.holiday => "holiday",
        Presence::NotScheduled => "rest",
    }
}
fn annotation(m: &Member, c: Cell) -> String {
    if let Some(i) = c.absence {
        let a = &m.absences[i];
        if c.state == Presence::Tentative {
            return format!("{} · {}", a.label, pending_leave_label(&a.request.status));
        }
        return a.label.clone();
    }
    match c.state {
        Presence::Present => "Présent",
        Presence::NotScheduled if c.holiday => "Férié",
        Presence::NotScheduled => "Repos",
        Presence::OutsideMembership => "Hors équipe",
        Presence::Away => "Absent",
        Presence::Tentative => "En attente",
    }
    .into()
}
fn badge(m: &Member, c: Cell, short: bool) -> Markup {
    let text = annotation(m, c);
    html! {span class=(tone(c)) title=(&text){
    @if short{(match c.state{Presence::Present=>"P",Presence::Away=>"A",Presence::Tentative=>"NV",Presence::OutsideMembership=>"·",Presence::NotScheduled if c.holiday=>"F",_=>"–"})}
    @else{(text)}
    }}
}
// Les mêmes repères filtrés alimentent l’infobulle et le nom accessible du lien.
fn day_description(date: NaiveDate, markers: &[grid::Marker]) -> String {
    let mut label = home::long_date(date);
    for marker in markers {
        label.push_str(" · ");
        match marker.kind {
            "Anniversaire" => label.push_str("Anniversaire de "),
            "Férié" => label.push_str("Jour férié : "),
            kind => {
                label.push_str(kind);
                label.push_str(" : ");
            }
        }
        label.push_str(&marker.label);
    }
    label
}
fn member(m: &Member) -> Markup {
    html! {(&m.person.name)@if m.temporary{span.meta{" · contrat temporaire"}}}
}
fn count(c: Count) -> Markup {
    html! {span class=(if c.short(){"error"}else{""}) title=(format!("{} présents, {} en attente, minimum {}",c.present(),c.pending,c.required)){
    (c.present())"/"(c.scheduled) @if c.pending>0{" −"(c.pending)" NV"} @if c.short(){" ⚠"}
    }}
}
fn detail(v: &View, i: usize) -> Markup {
    let d = v.data.days[i];
    let key = d.to_string();
    html! {
    section id="jour"{
    div.calbar{h2{(weekday(d))" "(pages::date_fr(&key))}a href=(&v.nav.current){"Fermer le détail"}}
    @for marker in v.labels.get(&d).into_iter().flatten(){
    article{div{strong{(marker.kind)" · "(&marker.label)} @if let Some(extra)=&marker.text{p{(extra)}}}}
    }
    @for (label,c) in ["Matin","Après-midi"].into_iter().zip(v.data.totals[i]){
    p{strong{(label)" · "}(count(c))" · "(c.projected())" présence(s) après pré-validation"
    @if c.required>0{" · minimum "(c.required)}}
    }
    div.scroll{table.cal{thead{tr{th{"Personne"}th{"Matin"}th{"Après-midi"}}}
    tbody{@for &j in &v.visible{
    @let m=&v.data.members[j];
    @if m.visible_on(d){tr{th scope="row"{(member(m))}@for c in v.data.cells[j][i]{td{(badge(m,c,false))}}}}
    }}
    }}
    div.calbar{
    @if v.create{a href={"/poser?start="(key)"&end="(key)}{"Poser cette journée"}}
    @if v.record{a href={"/equipe/absences?date="(key)}{"Enregistrer une absence"}}
    }
    }}
}
fn select(v: &View) -> Markup {
    html! {
    @if v.create&&v.base.selection{
    section{h2{"Sélectionner mes demi-journées"}
    p.meta{"Choisissez deux demi-journées dans le tableau ou faites glisser le pointeur. Vous pouvez aussi utiliser les listes ci-dessous."}
    form id="range" method="get" action="/calendrier/selection"{
    div.calfilters{
    @for (key,label) in [("debut","Premier point"),("fin","Dernier point")]{
    label{(label)select name=(key){@for d in &v.data.days{
    @for (part,title) in [("M","matin"),("A","après-midi")]{
    @let selected=v.win.selected_day.as_ref().is_some_and(|s|*s==d.to_string())||v.win.selected_day.is_none()&&*d==v.today;
    option value={(d)"/"(part)} selected[selected&&((key=="debut")==(part=="M"))]{(weekday(*d))" "(pages::date_fr(&d.to_string()))" · "(title)}
    }
    }}}
    }
    }
    output id="range-status" aria-live="polite"{}button{"Préparer ma demande"}
    }}
    }
    }
}
fn positions(v: &View) -> Vec<TeamGroup> {
    let people = v.visible.iter().map(|&j| v.data.members[j].person.clone()).collect::<Vec<_>>();
    if v.scope.global() || v.scope.selected.my_teams {
        group_calendar_members_by_teams(
            &people,
            &v.scope.teams,
            &PeriodBounds { start: v.win.start.clone(), end: v.win.end.clone() },
        )
    } else {
        let name = v
            .scope
            .teams
            .iter()
            .find(|t| Some(&t.id) == v.scope.selected.team_id.as_ref())
            .map_or("Mon calendrier", |t| &t.name);
        vec![TeamGroup {
            id: v.scope.selected.team_id.clone().unwrap_or_default(),
            name: name.into(),
            placements: people
                .into_iter()
                .map(|member| TeamPlacement { member, secondary: false, also_in: vec![] })
                .collect(),
        }]
    }
}
fn row(v: &View, j: usize, team: &str, i: usize) -> [Cell; 2] {
    let m = &v.data.members[j];
    if let Some(p) = m.teams.get(team)
        && !p.contains(v.data.days[i])
    {
        [Cell::outside(); 2]
    } else {
        v.data.cells[j][i]
    }
}
fn heat_options(v: &View) -> Markup {
    let team = if v.scope.global() {
        "Toutes les équipes"
    } else if v.scope.selected.my_teams {
        "Mes équipes"
    } else {
        v.scope
            .teams
            .iter()
            .find(|t| Some(&t.id) == v.scope.selected.team_id.as_ref())
            .map_or("Moi uniquement", |t| t.name.as_str())
    };
    let link = |members, dense| {
        format!(
            "{}&mode={}&densite={}",
            v.nav.current,
            if members { "membres" } else { "equipe" },
            if dense { "compacte" } else { "confort" }
        )
    };
    html! {
        div.heat-options{
            span{(calendar_period_label(&v.win))" · "(team)}
            div.heat-switches{
            div role="tablist" aria-label="Mode d’affichage"{
                @for (members,label,icon) in [(false,"Équipe","LayoutGrid"),(true,"Membres","Users")]{
                    a role="tab" aria-selected=(members==v.by_member) aria-label=(label) aria-controls="calendrier-surface" href=(link(members,v.dense)){
                       (icons::icon(icon)) span{(label)}
                    }
                }
            }
            div role="group" aria-label="Densité de la grille"{
                @for (dense,label) in [(false,"Confort"),(true,"Compacte")]{
                    a aria-current=[(dense==v.dense).then_some("true")] href=(link(v.by_member,dense)){(label)}
                }
            }
            }
        }
    }
}

fn period_title(v: &View) -> &'static str {
    match v.base.choice.period {
        CalendarPeriod::Semaine => " de la semaine",
        CalendarPeriod::Mois => " du mois",
        CalendarPeriod::Trimestre => " du trimestre",
        CalendarPeriod::Semestre => " du semestre",
        CalendarPeriod::Annee => " de l’année",
    }
}
fn daily_totals(v: &View) -> Markup {
    html! {
    tr.daily-totals{th scope="row"{"Présents M/A"}@for (date,totals) in v.data.days.iter().zip(&v.data.totals){
        td.current-day[*date==v.today]{div.halves{@for c in totals{
            span.error[c.short()] title={(c.present())" présents sur "(c.scheduled)", "(c.pending)" en attente, minimum "(c.required)}{
                @if c.scheduled==0{"–"}@else{(c.present())}
            }
        }}}
    }}
    }
}
fn table(v: &View, links: &[String]) -> Result<Markup> {
    let wide = is_wide_calendar_choice(&v.base.choice);
    let compact = v.base.choice.display == CalendarDisplay::Compact;
    let yearly = v.base.choice.period == CalendarPeriod::Annee;
    let per_day = wide && (!yearly || compact);
    let weeks = if wide { calendar_week_columns(&v.win.start, &v.win.end).map_err(|_| invalid())? } else { Vec::new() };
    let mut columns = Vec::new();
    if wide && !per_day {
        for week in &weeks {
            let a = v.win.days.partition_point(|s| s < &week.start);
            let b = v.win.days.partition_point(|s| s <= &week.end);
            if a < b {
                columns.push((
                    a,
                    b,
                    week.week.to_string(),
                    v.nav.week(&v.base, &v.win.days[a]).map_err(|_| invalid())?,
                ));
            }
        }
    } else {
        for (i, &d) in v.data.days.iter().enumerate() {
            columns.push((i, i + 1, format!("{} {:02}", weekday(d), d.day()), links[i].clone()));
        }
    }
    let mut groups = Vec::<(String, usize)>::new();
    if wide {
        // Une semaine qui chevauche deux mois appartient au mois de son premier jour affiché.
        for (start, _, _, _) in &columns {
            let month = month_name(&v.win.days[*start]);
            if let Some((prev, n)) = groups.last_mut()
                && *prev == month
            {
                *n += 1;
            } else {
                groups.push((month, 1));
            }
        }
    }
    let record_day = v
        .win
        .selected_day
        .clone()
        .unwrap_or_else(|| if v.data.days.contains(&v.today) { v.today.to_string() } else { v.win.start.clone() });
    let teams = positions(v);
    let grouped = v.scope.global() || v.scope.selected.my_teams;
    let marked_days = !wide && v.labels.values().flatten().any(|m| matches!(m.kind, "Férié" | "Vacances scolaires"));
    let index = v.data.members.iter().enumerate().map(|(i, m)| (&m.person.id, i)).collect::<HashMap<_, _>>();
    Ok(html! {
    div.planning-frame{
    div.grid-heading{
        div{
            @if compact{
                h2{"Équipe — frise compacte"}
                p{"Chaque barre est divisée en deux : matin à gauche, après-midi à droite. "
                    (if wide{"Les numéros de semaine ouvrent le détail."}else{"Cliquez une journée pour voir tous les détails."})}
            }@else{
            h2{"Planning" (period_title(v))}
            p{(if per_day{"Une colonne par jour, coupée en deux : matin en haut, après-midi en bas. Les numéros de semaine ouvrent le détail."}else if wide{"Une colonne par semaine ; cliquez un numéro de semaine pour l’ouvrir en détail."}else{"Chaque journée est divisée en deux : M = matin, A = après-midi."})}
            }
        }
        div.grid-tools{
            @if !compact{
                @match v.scope.minimum{
                    agenda::Threshold::Absolute(n)=>{span{"Couverture minimale : " strong{(n)" présent"@if n>1{"s"}}}}
                    agenda::Threshold::Percent(n)=>{span{"Couverture minimale : " strong{(n)" % de l’effectif"}}}
                    _=>{}
                }
            }
            @if grouped && teams.len()>1{
                div.fold-groups role="group" aria-label="Groupes d’équipe" hidden{
                    button.secondary type="button" data-fold="all"{(icons::icon("ChevronsDownUp"))"Tout replier"}
                    button.secondary type="button" data-fold="none"{(icons::icon("ChevronsUpDown"))"Tout déplier"}
                }
            }
            @if (wide || (!compact && v.base.choice.period==CalendarPeriod::Mois)) && v.data.days.contains(&v.today){
                button.secondary id="grid-today" hidden type="button"{(icons::icon("LocateFixed"))"Aller à aujourd’hui"}
            }
        }
    }
    div.scroll tabindex="0" role="region" aria-label="Planning des équipes"{
    table.cal.compact[compact].wide[wide].per-day[per_day].six-months[v.base.choice.period==CalendarPeriod::Semestre].annual[yearly].with-markers[marked_days].short-week[v.data.days.len()==7]
        aria-label=[compact.then_some("Présences par personne et par jour. Gauche = matin, droite = après-midi.")]{
    @if !compact{
        caption.visually-hidden{
            @if per_day{"Présences par personne et par jour. Chaque case est coupée en deux : matin en haut, après-midi en bas. Les hachures signalent une demande "(PENDING_LEAVE_LABEL)"."}
            @else if yearly{"Absences par personne et par semaine : plus la case est foncée, plus la semaine compte d’absences ; les hachures signalent une demande "(PENDING_LEAVE_LABEL)"."}
            @else{"Présences par personne, jour, matin et après-midi. "(PENDING_LEAVE_LABEL)" : repère NV."}
        }
    }
    @if !compact && !wide || per_day{
        colgroup{col;@for (a,_,_,_) in &columns{
            @let d=v.data.days[*a];
            col.day-column.current-day[!compact && d==v.today].start-period[per_day && (d.weekday().number_from_monday()==1 || d.day()==1)];
        }}
    }
    thead{
    @if wide{tr.month-row{th scope="col"{(&v.win.start[..4])} @for (name,n) in groups{th scope="colgroup" colspan=(n){span{@if per_day && !compact{(name.to_lowercase())}@else{(name)}}}}}}
    @if per_day{
        tr.week-row{th scope="row"{"Semaine"}
            @for week in &weeks{
                @let start=week.days.first().ok_or_else(invalid)?;
                @let href=v.nav.week(&v.base,start).map_err(|_|invalid())?;
                @let now=week.days.contains(&v.today.to_string());
                th scope="colgroup" colspan=(week.days.len()) .today[compact && now] .this-week[now]{
                    a href=(href) aria-label={"Semaine "(week.week)" du "(pages::date_fr(start))}{
                        @if !compact && week.days.len()>2{"S"}(week.week)
                    }
                }
            }
        }
        @if !compact{
            tr.date-row{th scope="col"{"Personne"}
                @for (i,d) in v.data.days.iter().enumerate(){
                    @let labels=v.labels.get(d).into_iter().flatten();
                    th scope="col" .weekend[d.weekday().number_from_monday()>=6] .today[*d==v.today] .holiday[labels.clone().any(|m|m.kind=="Férié")] .vacation[labels.clone().any(|m|m.kind=="Vacances scolaires")]{
                        @let description=day_description(*d,v.labels.get(d).map_or(&[],Vec::as_slice));
                        a href=(&links[i]) title=(&description) aria-current=[(*d==v.today).then_some("date")]
                            aria-label={(&description)" — ouvrir le détail du jour"}{(d.day())}
                    }
                }
            }
            tr.present-row{th scope="row"{"Présents"}
                @for totals in &v.data.totals{
                    @let minimum=totals.iter().filter(|c|c.scheduled>0).map(|c|c.present()).min();
                    th.shortage[totals.iter().any(|c|c.short())] title={"Matin "(totals[0].present())" · Après-midi "(totals[1].present())}{
                        @if let Some(n)=minimum{(n)}
                    }
                }
            }
        }
    }@else if wide{
        tr.week-numbers{th scope="col"{"Personne"}
            @for (a,b,week,href) in &columns{
                th scope="col" .today[v.data.days[*a..*b].contains(&v.today)]{
                    a href=(href) aria-label={"Semaine "(week)" du "(pages::date_fr(&v.win.days[*a]))" au "(pages::date_fr(&v.win.days[*b-1]))}{(week)}
                }
            }
        }
        tr.week-peak{th scope="row"{"Absents (pic)"}
            @for (a,b,week,_) in &columns{
                @let halves=v.data.totals[*a..*b].iter().flatten();
                @let peak=halves.clone().map(|c|c.away).max().unwrap_or_default();
                @let below=halves.clone().any(|c|c.short());
                th.shortage[below] title={"Semaine "(week)" : jusqu’à "(peak)" absent"@if peak>1{"s"}" sur une même demi-journée"@if below{" — couverture sous le seuil"}}{
                    @if peak>0{(peak)}
                }
            }
        }
    }@else{
    tr{th scope="col" aria-label="Personne"{@if !compact{"Personne"}}
    @for (a,b,_,href) in &columns{
    @let days=&v.data.days[*a..*b];
    @let marked=|kind:&str|days.iter().any(|d|v.labels.get(d).is_some_and(|list|list.iter().any(|m|m.kind==kind)));
    th scope="col" .weekend[days[0].weekday().number_from_monday()>=6] .today[days.contains(&v.today)] .vacation[marked("Vacances scolaires")] .holiday[marked("Férié")]{
    @let description=day_description(days[0],v.labels.get(&days[0]).map_or(&[],Vec::as_slice));
    a href=(href) title=(&description) aria-current=[(days[0]==v.today).then_some("date")]
        aria-label={(&description)" — ouvrir le détail du jour"}{
        @if compact{
            @if v.data.days.len()==7{(weekday(days[0]).to_lowercase())". "}
            @else{span{(weekday(days[0]).to_lowercase().chars().take(2).collect::<String>())}}
            (days[0].day())
        }
        @else{(days[0].day()) small{(weekday(days[0]).to_lowercase())"."}}
    }
    @if !compact||v.data.days.len()==7{
        @let holiday=marked("Férié");
        @let school=marked("Vacances scolaires");
        @if holiday||school{
            div.day-markers{
                @if holiday{small.holiday-title{(icons::icon("PartyPopper"))"Férié"}}
                @if school{small.school-title title="Vacances scolaires"{(icons::icon("GraduationCap"))"Vac."}}
            }
        }
    }
    @let birthdays=days.iter().filter_map(|d|v.labels.get(d)).flatten().filter(|m|m.kind=="Anniversaire").count();
    @if birthdays>0{small.day-birthday title="Anniversaire"{"🎂"@if birthdays>1&&(!compact||v.data.days.len()==7){" ×"(birthdays)}}}
    @if marked("Événement") || marked("Période sensible"){small title="Repère du calendrier"{" •"}}
    }
    }}
    }
    @if !wide{
    @if v.create&&v.base.selection{
      tr id="range-row" hidden{th scope="row"{"Ma sélection"}
        @for d in &v.data.days{
           td{@for (short,label) in [("M","matin"),("A","après-midi")]{
              button type="button" aria-pressed="false" aria-label={(pages::date_fr(&d.to_string()))" "(label)} data-point={(d)"/"(short)}{(short)}
           }}
        }
      }
    }
    tr.half-labels{th scope="row"{(if compact&&v.create{"Sélection M/A"}else{"Demi-journée"})}@for date in &v.data.days{
        @let holiday=v.labels.get(date).is_some_and(|labels|labels.iter().any(|m|m.kind=="Férié"));
        td.current-day[*date==v.today].holiday[holiday]{div.halves{span{"M"}span{"A"}}}
    }}
    @if !compact{(daily_totals(v))}
    }}
    @for group in &teams{
    tbody{
    @if grouped{
        tr.group-head{th scope="rowgroup" colspan=(columns.len()+1){
            @let count=group.placements.len();
            button.secondary type="button" data-calendar-group=(&group.id) aria-expanded="true" disabled{
                (icons::icon("ChevronDown"))(icons::icon("ChevronRight"))(&group.name)
                span{"("(count)" personne"@if count>1{"s"}")"}
            }
        }}
    }
    @for place in &group.placements{
    @let j=index[&place.member.id];
    @let m=&v.data.members[j];
    tr{th scope="row"{
    @let face=v.data.portraits.get(&m.person.id);
    @let record=html!{
    @if v.recordable.contains(&m.person.id){
        a.quick-record aria-label={"Enregistrer un congé pour "(&m.person.name)} href={"/equipe/absences?personne="(clocking::url_encode(&m.person.id))"&debut="(&record_day)"&fin="(&record_day)}{(icons::icon("Plus"))}
    }
    };
    div.member-line{
        @if let Some(face)=face{(face)}
        span.member-label title=(&m.person.name){(member(m))}
        (record)
    }
    @if place.secondary{span.meta{" · renfort"}}
    @if !place.also_in.is_empty(){div.meta{"Également dans "(place.also_in.join(", "))}}
    }
    @for (a,b,_,_) in &columns{
    @if wide&&!per_day{
    @let codes=(*a..*b).flat_map(|i|row(v,j,&group.id,i).map(|c|half_code(c.state))).collect::<Vec<_>>();
    @let s=summarize_week(&codes);
    @let text=week_cell_label(&s);
    td.week.w1[s.level==1].w2[s.level==2].w3[s.level==3]
        .unworked[s.worked==0 && s.outside==0].outside[s.worked==0 && s.outside>0]
        .pending[s.tentative>0] title=(&text) aria-label=(&text){}
    }@else{
    @let halves=row(v,j,&group.id,*a);
    td.today[v.data.days[*a]==v.today]{
    @if per_day{
        div.halves role="img" aria-label={"Matin · "(annotation(m,halves[0]))" / Après-midi · "(annotation(m,halves[1]))}{
            @for part in halves{span class=(tone(part)) title=(annotation(m,part)){}}
        }
    }@else{div.halves{(badge(m,halves[0],compact))(badge(m,halves[1],compact))}}
    }
    }
    }
    }
    }}
    }
    @if compact&&!wide{tfoot{(daily_totals(v))}}
    }
    }
    (legend(v))
    }
    })
}
// La liste et les cases civiles incluent les jours de repos couverts par une
// demande. Les cellules de présence, elles, ne décomptent que les jours travaillés.
// grid a déjà limité les demandes à la visibilité du membre et masqué les motifs.
type DayAbsence<'a> = (&'a Member, &'a crate::agenda::Absence);

fn day_absences(v: &View, i: usize) -> Vec<DayAbsence<'_>> {
    let date = v.win.days[i].as_str();
    let mut entries = Vec::new();
    for &j in &v.visible {
        let member = &v.data.members[j];
        if !member.visible_on(v.data.days[i]) {
            continue;
        }
        if let Some(absence) = crate::agenda::Absence::for_day(&member.absences, date) {
            entries.push((member, absence));
        }
    }
    entries
        .sort_by_key(|(member, a)| (crate::calendar::is_pending_leave_status(&a.request.status), &member.person.name));
    entries
}

fn absences(entries: &[DayAbsence<'_>]) -> Markup {
    html! {
    @for &(m,absence) in entries{
        @let pending=crate::calendar::is_pending_leave_status(&absence.request.status);
        @let label=if pending{format!("{} · {}",absence.label,pending_leave_label(&absence.request.status))}else{absence.label.clone()};
        @let caption=format!("{} — {}{}",m.person.name,label,if m.temporary{" · contrat temporaire"}else{""});
        @let color=crate::daily::normalize_hex_color(absence.color.as_deref()).ok().flatten();
        div.absence.pending[pending] data-color=[color.as_deref()] title=(&caption){
            @if let Some(color)=color{
                svg width="100%" height="100%" aria-hidden="true"{rect width="100%" height="100%" fill=(color){}}
            }
            @let (first,surname)=m.person.name.split_once(' ').unwrap_or((&m.person.name,""));
            span.absence-name{
                @if pending{span aria-hidden="true"{"NV "}}
                (first)
                span.absence-description{" "(surname)" — "(label)@if m.temporary{" · contrat temporaire"}}
                @if m.temporary{span aria-hidden="true"{" ◇"}}
            }
        }
    }
    }
}
fn legend(v: &View) -> Markup {
    let compact = v.base.choice.display == CalendarDisplay::Compact;
    let planning = v.base.choice.display == CalendarDisplay::Planning;
    let split_days = matches!(v.base.choice.period, CalendarPeriod::Trimestre | CalendarPeriod::Semestre);
    html! {
            div.list-key{
                span.key-away{" Absence confirmée" @if !planning && !compact{" (couleur de la personne)"}}
                @if compact{
                    span.key-horizontal{" Gauche = matin, droite = après-midi"}
                    @if !is_wide_calendar_choice(&v.base.choice){span{"P présent · A absent · NV en attente · F férié · – repos · · hors équipe."}}
                }@else if planning && split_days{
                    span.key-vertical{" Haut = matin, bas = après-midi"}
                }
                span.key-pending{b aria-hidden="true"{"NV"} " " i aria-hidden="true"{}" "(PENDING_LEAVE_LEGEND)" — la personne reste comptée présente"}
                span.key-rest{" Non travaillé"}span.key-out{" Hors équipe sur ces dates"}span.key-today{" Aujourd’hui"}@if v.data.can_contract{span.key-temporary{" repère : contrat temporaire"}}
                (marker_key(false, false))
                span{
                    @if (!planning && !compact) || v.labels.values().flatten().any(|m| m.kind=="Anniversaire"){
                        "🎂 Anniversaire · "
                    }
                    "📅 Moment d’équipe"
                }
            }
    }
}
fn list(v: &View, links: &[String], actions: &Markup) -> Markup {
    let long = v.data.days.len() > 31;
    let school = marker_ranges(v, "Vacances scolaires");
    let days = v
        .data
        .days
        .iter()
        .copied()
        .enumerate()
        .filter_map(|(i, date)| {
            let entries = day_absences(v, i);
            let event =
                v.labels.get(&date).is_some_and(|markers| markers.iter().any(|m| m.kind != "Vacances scolaires"));
            (date == v.today || event || !entries.is_empty()).then_some((i, date, entries))
        })
        .collect::<Vec<_>>();
    html! {
        section.calendar-list{
            div.list-heading{
                h2{"Liste"(period_title(v))
                    @if v.data.days.contains(&v.today){a id="list-today" href="#liste-aujourdhui"{(icons::icon("LocateFixed"))"Aller à aujourd’hui"}}
                }
                @if !actions.0.is_empty(){
                    details.list-tools{summary aria-label="Actions et abonnements du calendrier" title="Actions et abonnements du calendrier"{(icons::icon("Ellipsis"))}(actions)}
                }
            }
            p{(if long{"Regroupée par mois et par semaine. Seuls les jours avec un événement, une absence, un anniversaire ou un férié sont listés."}
               else{"Les journées concernées, avec les absences confirmées, les demandes en attente, les anniversaires et les moments d’équipe."})}
            @if !school.is_empty(){
                h3.school-heading{"Périodes scolaires de la vue"}
                @for (start,end,m) in school{
                    a.school-range href=(&links[start]) title=[m.text.as_deref()]{
                        (icons::icon("GraduationCap"))
                        div{strong{(&m.label)}
                            p{(v.data.days[start].format("%d/%m"))" → "(v.data.days[end].format("%d/%m"))
                            @if let Some(zone)=&m.text{" · "(zone)}" · jours travaillés"}
                        }
                    }
                }
            }
            @if days.is_empty(){
                div.empty-mail{
                    (icons::icon("EmptyTray"))
                    h3{"Aucune journée à lister"}
                    p{"Aucune absence, demande, anniversaire, férié ou moment d’équipe ne correspond aux filtres sur cette période."}
                }
            }
            @for month in days.chunk_by(|a,b|a.1.month()==b.1.month()&&a.1.year()==b.1.year()){
                h3{(crate::calendar::MONTH_NAMES[month[0].1.month0() as usize])" " span{(month[0].1.year())}}
                @for week in month.chunk_by(|a,b|a.1.iso_week()==b.1.iso_week()){
                    @if long{h4{"Semaine "(week[0].1.iso_week().week())}}
                    @for &(i,d,ref entries) in week{
                        @let absent=entries.len();
                        @let pending=entries.iter().filter(|(_,a)|crate::calendar::is_pending_leave_status(&a.request.status));
                        @let count=pending.clone().count();
                        @let markers=v.labels.get(&d).into_iter().flatten();
                        @let holiday=markers.clone().any(|m|m.kind=="Férié");
                        @let vacation=markers.clone().any(|m|m.kind=="Vacances scolaires");
                        article.list-day.holiday[holiday].vacation[vacation] id=[(d==v.today).then_some("liste-aujourdhui")] data-today[d==v.today]{
                            div.list-date{
                                a href=(&links[i]) title=(pages::date_fr(&d.to_string())){(home::long_date(d))}
                                @for m in markers.clone(){
                                    @match m.kind{
                                        "Vacances scolaires"=>span.school-day title=(&m.label){"· Vacances scolaires"},
                                        "Férié"=>span.holiday-name{"· "(&m.label)},
                                        _=>{},
                                    }
                                }
                                @if absent>0{span{"· "(absent)" absent"@if absent>1{"s"}
                                    @if count>1{", "(count)" demandes en attente de pré-validation"}
                                    @else if let Some((_,a))=pending.clone().next(){", 1 demande "(pending_leave_label(&a.request.status))}
                                }}
                            }
                            @for m in markers.clone().filter(|m|!matches!(m.kind,"Vacances scolaires"|"Férié")){
                                p{(m.kind)" · "(&m.label)@if let Some(s)=&m.text{" — "(s)}}
                            }
                            @if absent>0{(absences(entries))}
                            @else if !markers.clone().any(|m|!matches!(m.kind,"Vacances scolaires"|"Férié")){p{"Personne d’absent."}}
                        }
                    }
                }
            }
            (legend(v))
        }

    }
}
fn heat(v: &View, i: usize, person: Option<usize>) -> (u8, String) {
    let (scheduled, absent, nv) = if let Some(row) = person {
        let t = summarize_week(&v.data.cells[row][i].map(|c| half_code(c.state)));
        return (t.level, week_cell_label(&t));
    } else {
        let [a, b] = v.data.totals[i];
        (a.scheduled + b.scheduled, a.away + b.away, a.pending + b.pending)
    };
    let n = if absent == 0 || scheduled == 0 {
        0
    } else if absent * 2 < scheduled {
        1
    } else if absent * 5 < scheduled * 4 {
        2
    } else {
        3
    };
    (n, format!("{} d’absence, {} en attente", half_days_label(absent), half_days_label(nv)))
}
fn calendar_day(v: &View, i: usize, link: &str) -> Markup {
    let date = v.data.days[i];
    let markers = v.labels.get(&date).into_iter().flatten();
    let holiday = markers.clone().any(|m| m.kind == "Férié");
    let vacation = markers.clone().any(|m| m.kind == "Vacances scolaires");
    let shortage = v.data.totals[i].iter().any(|c| c.short());
    let entries = day_absences(v, i);
    if v.base.choice.period == CalendarPeriod::Annee {
        let pending = entries.iter().any(|(_, a)| crate::calendar::is_pending_leave_status(&a.request.status));
        let birthday = markers.clone().any(|m| m.kind == "Anniversaire");
        let event = markers.clone().any(|m| m.kind == "Événement");
        let mut summary = format!("{} · {}", home::long_date(date), heat(v, i, None).1);
        for m in markers {
            summary.push_str(&format!(" · {} {}", m.kind, m.label));
        }
        return html! {
            a.day.weekend[date.weekday().number_from_monday()>=6].holiday[holiday].vacation[vacation].today[date==v.today].shortage[shortage].with-absences[!entries.is_empty()]
                data-date=(&v.win.days[i]) href=(link) aria-label=(&summary) title=(&summary){
                span{(date.day())}
                @if !entries.is_empty(){span.day-count{(entries.len())}}
                @if pending || event || birthday{
                    span.day-news aria-hidden="true"{@if pending{"NV"} @if event{"📅"} @if birthday{"🎂"}}
                }
            }
        };
    }
    html! {
        div.day.weekend[date.weekday().number_from_monday()>=6].holiday[holiday].vacation[vacation].today[date==v.today].shortage[shortage]{
            a data-date=(&v.win.days[i]) data-weekday=(weekday(date)) href=(link) aria-label={(home::long_date(date))" · "(heat(v,i,None).1)}{(date.day())}
            @for m in markers{
                @if m.kind=="Anniversaire"{a.birthday href=(link) title={"Anniversaire de "(&m.label)}{"🎂 "(m.label.split_whitespace().next().unwrap_or_default())}}
                @else if m.kind!="Vacances scolaires"{div.marker title=[m.text.as_deref()]{(&m.label)}}
            }
            (absences(&entries))
        }
    }
}
fn detailed_calendar(v: &View, links: &[String]) -> Result<Markup> {
    let week = v.base.choice.period == CalendarPeriod::Semaine;
    let month = v.base.choice.period == CalendarPeriod::Mois;
    let year = v.base.choice.period == CalendarPeriod::Annee;
    Ok(html! {
        section.fullmonth.calendar-list{
            div.grid-heading{div{
                h2{"Calendrier"(period_title(v))}
                p{
                    @if year{"Douze mois muraux : le chiffre indique le nombre d’absents, la pastille NV une demande en attente. Cliquez un jour pour le détail."}
                    @else{"Une case par jour : moments d’équipe, anniversaires, absences confirmées et demandes en attente. Cliquez un jour pour le détail."}
                }
            }}
            @if week||month{
                div.calendar-days.week-only[week].month-only[month]{
                    @if month{
                        @for name in WEEKDAYS{strong{(name.to_lowercase())"."}}
                        @for _ in 0..v.data.days[0].weekday().num_days_from_monday(){span.blank aria-hidden="true"{}}
                    }
                    @for (i,link) in links.iter().enumerate(){(calendar_day(v,i,link))}
                }
            }@else{
                div.calendar-blocks.year[year]{
                    @for layout in period_heatmap_layout(&v.win.start,&v.win.end).map_err(|_|invalid())?{
                        div{
                            div.calendar-month-title{
                                h3{(month_name(&layout.month))" " span{(&layout.month[..4])}}
                                @if year{span{"chiffre = absents"}}
                            }
                            div.calendar-days{
                                @for name in WEEKDAYS{strong{(name.to_lowercase())"."}}
                                @for key in layout.weeks.iter().flatten(){
                                    @if let Ok(i)=v.win.days.binary_search(key){
                                        (calendar_day(v,i,&links[i]))
                                    }@else{span.blank aria-hidden="true"{}}
                                }
                            }
                        }
                    }
                }
            }
            (legend(v))
        }
    })
}
fn months(v: &View, links: &[String]) -> Result<Markup> {
    let layouts = period_heatmap_layout(&v.win.start, &v.win.end).map_err(|_| invalid())?;
    let people = if v.by_member { v.visible.iter().copied().map(Some).collect::<Vec<_>>() } else { vec![None] };
    Ok(html! {
        (marker_key(true, true))
        @for person in people{
            @if let Some(j)=person{h2{(member(&v.data.members[j]))}}
            div.months.dense[v.dense].member-months[person.is_some()]{
                @for layout in &layouts{
                    section{
                        div.month-heading{h3{(month_name(&layout.month))}time datetime=(&layout.month){(&layout.month[..4])}}
                        div.month{
                            @for name in ["lu","ma","me","je","ve","sa","di"]{strong{(name)}}
                            @for week in &layout.weeks{
                                @for key in week{
                                    @if let Ok(i)=v.win.days.binary_search(key){
                                        @let d=v.data.days[i];
                                        @let (level,text)=heat(v,i,person);
                                        @let [a,b]=v.data.totals[i];
                                        @let markers=v.labels.get(&d).into_iter().flatten();
                                        @let pending=person.map_or(a.pending+b.pending>0,|j|v.data.cells[j][i].iter().any(|c|c.state==Presence::Tentative));
                                        @let rest=person.map_or(a.scheduled+b.scheduled==0,|j|v.data.cells[j][i].iter().all(|c|matches!(c.state,Presence::NotScheduled|Presence::OutsideMembership)));
                                        @let outside=person.is_some_and(|j|v.data.cells[j][i].iter().all(|c|c.state==Presence::OutsideMembership));
                                        @let away=person.is_some_and(|j|v.data.cells[j][i].iter().any(|c|c.state==Presence::Away));
                                        @let title=format!("{} · {}{}",pages::date_fr(key),if outside{"Hors équipe"}else if rest{"Non travaillé"}else{&text},if pending{" · NV"}else{""});
                                        a.day.(format!("w{level}")).today[d==v.today].rest[rest].outside[outside].pending[pending].away[away].holiday[markers.clone().any(|m|m.kind=="Férié")].vacation[markers.clone().any(|m|m.kind=="Vacances scolaires")] data-date=(key) aria-label=(&title) href=(&links[i]) title=(&title){
                                            @if !v.dense{time datetime=(key){(d.day())}}
                                            @if pending{span aria-hidden="true"{@if person.is_some(){"NV"}}}
                                        }
                                    }@else{span{}}
                                }
                            }
                        }
                        @let mut dates=layout.weeks.iter().flatten().filter(|d|v.win.days.binary_search(d).is_ok());
                        @if let Some(first)=dates.next(){
                            @let last=dates.next_back().unwrap_or(first);
                            div.heat-caption{
                                (french_day_range(first,last))
                                @if v.today.to_string().starts_with(&layout.month){" · "(v.today.format("%d"))" = aujourd’hui"}
                            }
                        }
                    }
                }
            }
        }
        div.heat-scale{
            @if v.by_member{span{"Présent"}span{"NV · demande en attente de pré-validation"}span{"Absent (absence confirmée)"}span.rest{"Non travaillé"}}
            @else{span{"Tout le monde"}span{"1–49 % d’absents"}span{"50–79 % d’absents"}span{"80 %+ d’absents"}span.pending{"NV · demandes en attente de pré-validation"}}
        }
        p.heat-help{"Une case = une journée. Survolez une case pour le détail (effectif planifié, absents, demandes en attente de pré-validation, fériés, vacances scolaires). Cliquez une case pour ouvrir le détail du jour."}
    })
}
// Ne regrouper que des repères identiques sur des jours consécutifs de la fenêtre.
fn marker_key(detailed: bool, heat: bool) -> Markup {
    html! {
        div.marker-key .heat-key[heat] role="list" aria-label="Légende des repères calendaires" {
            @for (kind, name, description) in [
                ("holiday", "Jour férié", "plein pour tous, discontinu selon le site"),
                ("school", "Vacances scolaires", "journée travaillée"),
            ] {
                span role="listitem" {
                    i class=(kind) aria-hidden="true" {}
                    span { b { (name) } @if detailed { " · " (description) } }
                }
            }
        }
    }
}

fn marker_ranges<'a>(v: &'a View, kind: &str) -> Vec<(usize, usize, &'a Marker)> {
    let mut ranges: Vec<(usize, usize, &Marker)> = Vec::new();
    for (i, d) in v.data.days.iter().enumerate() {
        for m in v.labels.get(d).into_iter().flatten().filter(|m| m.kind == kind) {
            if let Some((_, end, _)) = ranges
                .iter_mut()
                .rev()
                .find(|(_, last, prior)| *last + 1 == i && prior.label == m.label && prior.text == m.text)
            {
                *end = i;
            } else {
                ranges.push((i, i, m));
            }
        }
    }
    ranges
}
fn marker_date(day: NaiveDate) -> Markup {
    html! {time datetime=(day){(day.format("%d"))"/"(day.format("%m"))}}
}
pub(super) fn body(v: &View, actions: &Markup) -> Result<Markup> {
    let links = v
        .win
        .days
        .iter()
        .map(|d| v.nav.day(&v.base, &v.win, d).map(|p| format!("{p}#jour")).map_err(|_| invalid()))
        .collect::<Result<Vec<_>>>()?;
    let content = match v.base.choice.display {
        CalendarDisplay::Planning | CalendarDisplay::Compact => table(v, &links)?,
        CalendarDisplay::Calendrier => detailed_calendar(v, &links)?,
        CalendarDisplay::Chaleur => months(v, &links)?,
        CalendarDisplay::Liste => list(v, &links, actions),
    };
    Ok(html! {
    (select(v))
    @if let Some(selected)=&v.win.selected_day&&let Ok(i)=v.win.days.binary_search(selected){(detail(v,i))}
    @if v.visible.is_empty(){p{"Aucune personne ne correspond à cette sélection."}}
    @if v.data.totals.iter().flatten().any(|c|c.short()){p.error{"⚠ Le nombre de personnes présentes passerait sous le minimum de l’équipe pour au moins une demi-journée."}}
    @if v.labels.values().flatten().any(|m| m.kind!="Anniversaire"){
    section.markers{
        div.marker-head{
            div{h2{"Repères de la période"}p{"Deux marqueurs qui se superposent aux présences sans les masquer."}}
            (marker_key(true, false))
        }
        div.marker-groups{
            @for (kind,label,style) in [("Férié","Jours fériés","holiday-guide"),("Vacances scolaires","Vacances scolaires","school-guide")]{
                @let ranges=marker_ranges(v,kind);
                @if !ranges.is_empty(){
                    div class=(style){
                        @let school=kind=="Vacances scolaires";
                        strong{
                            (icons::icon(if school{"GraduationCap"}else{"PartyPopper"}))(label)
                            @if school&&let Some(zone)=&ranges[0].2.text{span{"· "(zone)}}
                        }
                        div.marker-links{
                        @for (start,end,m) in ranges{
                            a href=(&links[start]) title=[m.text.as_deref()]{
                                @if school{span{(&m.label)}}
                                b{(marker_date(v.data.days[start]))
                                @if start!=end{" → "(marker_date(v.data.days[end]))}}
                                @if !school{span{(&m.label)}}
                            }
                            }
                        }
                    }
                }
            }
        }
        @for kind in ["Période sensible","Événement"]{
            @for (start,end,m) in marker_ranges(v,kind){
                article{
                    a href=(&links[start]){(pages::date_fr(&v.data.days[start].to_string()))
                        @if start!=end{" → "(pages::date_fr(&v.data.days[end].to_string()))}}
                    div{(m.kind)" · "(&m.label) @if let Some(text)=&m.text{" — "(text)}}
                }
            }
        }
    }
    }
    @if v.base.choice.display==CalendarDisplay::Chaleur{(heat_options(v))}
    (content)
    p.meta{"NV = demande en attente de pré-validation, y compris renvoyée pour modification. Une absence confirmée prime sur une demande en attente. Les absences non publiques s’affichent simplement « Absent » ; les anniversaires n’affichent jamais l’année de naissance ni l’âge."}
    })
}
