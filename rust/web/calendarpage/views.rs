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
            div role="tablist" aria-label="Mode d’affichage"{
                @for (members,label,icon) in [(false,"Équipe","LayoutDashboard"),(true,"Membres","Users")]{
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
    tr.daily-totals{th scope="row"{"Présents M/A"}@for totals in &v.data.totals{
        td{div.halves{@for c in totals{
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
    let mut columns = Vec::new();
    if wide {
        for week in calendar_week_columns(&v.win.start, &v.win.end).map_err(|_| invalid())? {
            let a = v.win.days.partition_point(|s| s < &week.start);
            let b = v.win.days.partition_point(|s| s <= &week.end);
            if a < b {
                columns.push((
                    a,
                    b,
                    format!("S{}", week.week),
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
        for (start, end, _, _) in &columns {
            let month = month_name(&v.win.days[(*start + *end) / 2]);
            if let Some((prev, n)) = groups.last_mut()
                && *prev == month
            {
                *n += 1;
            } else {
                groups.push((month, 1));
            }
        }
    }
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
            p{(if wide{"Les colonnes regroupent les demi-journées par semaine."}else{"Chaque journée est divisée en deux : M = matin, A = après-midi."})}
            }
        }
        @match v.scope.minimum{
            agenda::Threshold::Absolute(n)=>{span{"Couverture minimale : " strong{(n)" présent"@if n>1{"s"}}}}
            agenda::Threshold::Percent(n)=>{span{"Couverture minimale : " strong{(n)" %"}}}
            _=>{}
        }
        @if v.data.days.contains(&v.today){button.secondary id="grid-today" hidden type="button"{(icons::icon("LocateFixed"))"Aller à aujourd’hui"}}
    }
    div.scroll tabindex="0" role="region" aria-label="Planning des équipes"{
    table class=(if compact{"cal compact"}else{"cal"}) {
    thead{
    @if wide{tr{th scope="col"{"Mois"} @for (name,n) in groups{th scope="colgroup" colspan=(n){(name)}}}}
    tr{th scope="col"{"Personne"}
    @for (a,b,label,href) in &columns{
    @let days=&v.data.days[*a..*b];
    @let marked=|kind:&str|days.iter().any(|d|v.labels.get(d).is_some_and(|list|list.iter().any(|m|m.kind==kind)));
    th scope="col" .today[days.contains(&v.today)] .vacation[marked("Vacances scolaires")] .holiday[marked("Férié")]{
    a href=(href){
        @if wide{(label)}
        @else if compact{(weekday(days[0]))". "(days[0].day())}
        @else{(days[0].day()) small{(weekday(days[0]).to_lowercase())"."}}
    }
    @if marked("Férié"){small.holiday-title{(icons::icon("PartyPopper"))"Férié"}}
    @if marked("Vacances scolaires"){small.school-title title="Vacances scolaires"{(icons::icon("GraduationCap"))"Vac."}}
    @if marked("Événement") || marked("Anniversaire") || marked("Période sensible"){span title="Repère du calendrier"{" •"}}
    }
    }}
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
    tr.half-labels{th scope="row"{(if compact&&v.create{"Sélection M/A"}else{"Demi-journée"})}@for _ in &v.data.days{td{div.halves{span{"M"}span{"A"}}}}}
    @if !compact{(daily_totals(v))}
    }}
    @for group in positions(v){
    tbody{tr class=[(v.scope.selected.team_id.as_deref()==Some(&group.id)).then_some("single-group")]{th scope="rowgroup" colspan=(columns.len()+1){(&group.name)" · "(group.placements.len())}}
    @for place in &group.placements{
    @let j=index[&place.member.id];
    @let m=&v.data.members[j];
    tr{th scope="row"{
    @if let Some(face)=v.data.portraits.get(&m.person.id){(face)}
    (member(m))
    @if place.secondary{span.meta{" · renfort"}}
    @if !place.also_in.is_empty(){div.meta{"Également dans "(place.also_in.join(", "))}}
    }
    @for (a,b,_,_) in &columns{
    @if wide{
    @let codes=(*a..*b).flat_map(|i|row(v,j,&group.id,i).map(|c|half_code(c.state))).collect::<Vec<_>>();
    @let s=summarize_week(&codes);
    td title=(week_cell_label(&s)) class={"week w"(s.level)}{
    @if s.worked==0{"–"}@else if s.away>0{(half_days_label(s.away))}@else{"P"}
    @if s.tentative>0{" NV"}
    }
    }@else{
    @let halves=row(v,j,&group.id,*a);
    td.today[v.data.days[*a]==v.today]{
    div.halves{(badge(m,halves[0],compact))(badge(m,halves[1],compact))}
    }
    }
    }
    }
    }}
    }
    @if compact&&!wide{tfoot{(daily_totals(v))}}
    }
    }
    p.meta{"P présent · A absent · NV en attente · F férié · – repos · · hors équipe. "(PENDING_LEAVE_LEGEND)}
    }
    })
}
fn absences(v: &View, i: usize) -> Markup {
    html! {
    @for &j in &v.visible{
    @let m=&v.data.members[j];
    @let [a,b]=v.data.cells[j][i];
    @if a.absence.is_some()||b.absence.is_some(){
    @if v.base.choice.display==CalendarDisplay::Liste{
        @let pending=a.state==Presence::Tentative||b.state==Presence::Tentative;
        @let label=if a.absence==b.absence{annotation(m,a)}else{
            format!("Matin · {} / Après-midi · {}",annotation(m,a),annotation(m,b))
        };
        @let id=a.absence.or(b.absence);
        @let caption=format!("{} — {}{}",m.person.name,label,if m.temporary{" · contrat temporaire"}else{""});
        div.absence.pending[pending] title=(&caption){
            @if let Some(color)=id.and_then(|id|crate::daily::normalize_hex_color(m.absences[id].color.as_deref()).ok().flatten()){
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
    }@else{
        div.absence{strong{(member(m))}" "
        @if a.absence==b.absence{(badge(m,a,false))}
        @else{
        @if a.absence.is_some(){"Matin "(badge(m,a,false))}
        @if b.absence.is_some(){" Après-midi "(badge(m,b,false))}
        }
        }
    }
    }
    }
    }
}
fn list(v: &View, links: &[String]) -> Markup {
    let long = v.data.days.len() > 31;
    let school = marker_ranges(v, "Vacances scolaires");
    let days = v
        .data
        .days
        .iter()
        .copied()
        .enumerate()
        .filter_map(|(i, date)| {
            let absent = v.visible.iter().filter(|&&j| v.data.cells[j][i].iter().any(|c| c.absence.is_some())).count();
            let event =
                v.labels.get(&date).is_some_and(|markers| markers.iter().any(|m| m.kind != "Vacances scolaires"));
            (date == v.today || event || absent > 0).then_some((i, date, absent))
        })
        .collect::<Vec<_>>();
    html! {
        section.calendar-list{
            h2{"Liste"(period_title(v))
                @if v.data.days.contains(&v.today){a href="#liste-aujourdhui"{"Aller à aujourd’hui"}}
            }
            p{(if long{"Regroupée par mois et par semaine. Seuls les jours avec un événement, une absence, un anniversaire ou un férié sont listés."}
               else{"Les journées concernées, avec les absences confirmées, les demandes en attente, les anniversaires et les moments d’équipe."})}
            @if !school.is_empty(){
                h3{"Périodes scolaires de la vue"}
                @for (start,end,m) in school{
                    a.school-range href=(&links[start]) title=[m.text.as_deref()]{
                        (&m.label)" · "(v.data.days[start].format("%d/%m"))
                        @if start!=end{" → "(v.data.days[end].format("%d/%m"))}
                    }
                }
            }
            @if days.is_empty(){p{"Aucun événement ni absence sur la période."}}
            @for month in days.chunk_by(|a,b|a.1.month()==b.1.month()&&a.1.year()==b.1.year()){
                h3{(crate::calendar::MONTH_NAMES[month[0].1.month0() as usize])" "(month[0].1.year())}
                @for week in month.chunk_by(|a,b|a.1.iso_week()==b.1.iso_week()){
                    @if long{h4{"Semaine "(week[0].1.iso_week().week())}}
                    @for &(i,d,absent) in week{
                        @let markers=v.labels.get(&d).into_iter().flatten();
                        @let holiday=markers.clone().any(|m|m.kind=="Férié");
                        @let vacation=markers.clone().any(|m|m.kind=="Vacances scolaires");
                        article.list-day.holiday[holiday].vacation[vacation] id=[(d==v.today).then_some("liste-aujourdhui")] data-today[d==v.today]{
                            a href=(&links[i]) title=(pages::date_fr(&d.to_string())){(home::long_date(d))}
                            @for m in markers.clone(){
                                @match m.kind{
                                    "Vacances scolaires"=>span.school-day title=(&m.label){" · Vacances scolaires"},
                                    "Férié"=>span.holiday-name{" · "(&m.label)},
                                    _=>p{(m.kind)" · "(&m.label)@if let Some(s)=&m.text{" — "(s)}},
                                }
                            }
                            @if absent>0{span{" · "(absent)" absent"@if absent>1{"s"}}(absences(v,i))}
                            @else if !markers.clone().any(|m|!matches!(m.kind,"Vacances scolaires"|"Férié")){p{"Personne d’absent."}}
                        }
                    }
                }
            }
            div.list-key{
                span.key-away{"Absence confirmée (couleur de la personne)"}span.key-pending{"NV · demande en attente de pré-validation (y compris renvoyée pour modification) — la personne reste comptée présente"}
                span.key-rest{"Non travaillé"}span.key-out{"Hors équipe sur ces dates"}span.key-today{"Aujourd’hui"}span{"◇ repère · contrat temporaire"}span.key-holiday{"Jour férié"}span.key-break{"Vacances scolaires"}
                span{"🎂 Anniversaire"}span{"📅 Moment d’équipe"}
            }
        }
        p.meta{"NV = demande en attente de pré-validation, y compris renvoyée pour modification. Une absence confirmée prime sur une demande en attente. Les absences non publiques s’affichent simplement « Absent ». Les anniversaires n’affichent jamais l’année de naissance ni l’âge."}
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
    let n = if scheduled == 0 { 0 } else { (3 * absent).div_ceil(scheduled) as u8 };
    (n, format!("{} d’absence, {} en attente", half_days_label(absent), half_days_label(nv)))
}
fn months(v: &View, links: &[String]) -> Result<Markup> {
    let layouts = period_heatmap_layout(&v.win.start, &v.win.end).map_err(|_| invalid())?;
    let map = v.base.choice.display == CalendarDisplay::Chaleur;
    let people = if map && v.by_member { v.visible.iter().copied().map(Some).collect::<Vec<_>>() } else { vec![None] };
    Ok(html! {
    @if map{p.meta{"La couleur indique la part des demi-journées d’absence confirmées. Choisissez un jour pour en voir le détail."}}
    @for person in people{
    @if let Some(j)=person{h2{(member(&v.data.members[j]))}}
    div class=(if map&&v.dense{"months dense"}else if map{"months"}else{"fullmonth"}){
    @for layout in &layouts{
    section{
    h3{(month_name(&layout.month))" "(&layout.month[..4])}
    div.month{
    @for name in WEEKDAYS{strong{(name)}}
    @for week in &layout.weeks{
    @for key in week{
    @if let Ok(i)=v.win.days.binary_search(key){
    @let d=v.data.days[i];
    @let (level,text)=heat(v,i,person);
    @let [a,b]=v.data.totals[i];
    div class={"day w"(level)@if d==v.today{" today"}@if a.short()||b.short(){" shortage"}}{
    a data-date=(key) aria-label={(pages::date_fr(key))" · "(text)} href=(&links[i]) title={(pages::date_fr(key))" · "(text)}{(d.day())
    @if map&&v.labels.contains_key(&d){" •"}
    @if map&&(a.short()||b.short()){" ⚠"}
    }
    @if !map{
    div.meta{(count(a))" · "(count(b))}
    @for m in v.labels.get(&d).into_iter().flatten(){div.marker{(m.kind)" · "(&m.label)}}
    (absences(v,i))
    }
    }
    }@else{span{}}
    }
    }
    }
    }
    }
    }
    }
    })
}
// Ne regrouper que des repères identiques sur des jours consécutifs de la fenêtre.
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
pub(super) fn body(v: &View) -> Result<Markup> {
    let links = v
        .win
        .days
        .iter()
        .map(|d| v.nav.day(&v.base, &v.win, d).map(|p| format!("{p}#jour")).map_err(|_| invalid()))
        .collect::<Result<Vec<_>>>()?;
    let content = match v.base.choice.display {
        CalendarDisplay::Planning | CalendarDisplay::Compact => table(v, &links)?,
        CalendarDisplay::Calendrier | CalendarDisplay::Chaleur => months(v, &links)?,
        CalendarDisplay::Liste => list(v, &links),
    };
    Ok(html! {
    (select(v))
    @if let Some(selected)=&v.win.selected_day&&let Ok(i)=v.win.days.binary_search(selected){(detail(v,i))}
    @if v.visible.is_empty(){p{"Aucune personne ne correspond à cette sélection."}}
    @if v.data.totals.iter().flatten().any(|c|c.short()){p.error{"⚠ Le nombre de personnes présentes passerait sous le minimum de l’équipe pour au moins une demi-journée."}}
    @if !v.labels.is_empty(){
    section.markers{
        div.marker-head{
            div{h2{"Repères de la période"}p{"Deux marqueurs qui se superposent aux présences sans les masquer."}}
            div.marker-key{span{b{"Jour férié"}" · plein pour tous, discontinu selon le site"}
                span{b{"Vacances scolaires"}" · journée travaillée"}}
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
                        @for (start,end,m) in ranges{
                            a href=(&links[start]) title=[m.text.as_deref()]{
                                @if school{(m.label)" "}
                                b{(v.data.days[start].format("%d/%m"))
                                @if start!=end{" → "(v.data.days[end].format("%d/%m"))}}
                                @if !school{" "(m.label)}
                            }
                        }
                    }
                }
            }
        }
        @for (d,markers) in &v.labels{
            @if let Ok(i)=v.data.days.binary_search(d){
                @for m in markers.iter().filter(|m|!matches!(m.kind,"Vacances scolaires"|"Férié")){
                    article{a href=(&links[i]){(pages::date_fr(&d.to_string()))}
                        div{(m.kind)" · "(&m.label) @if let Some(text)=&m.text{" — "(text)}}
                    }
                }
            }
        }
    }
    }
    @if v.base.choice.display==CalendarDisplay::Chaleur{(heat_options(v))}
    (content)
    })
}
