use super::*;
use maud::{Markup, html};

pub(in crate::web) fn minute(s: &str) -> Result<i32> {
    if let Some((h, m)) = s.split_once(':')
        && let (Ok(h), Ok(m)) = (h.parse::<i32>(), m.parse::<i32>())
        && (0..24).contains(&h)
        && (0..60).contains(&m)
    {
        return Ok(h * 60 + m);
    }
    Err(invalid("Saisissez les heures au format HH:MM."))
}
fn time(n: i32) -> String {
    format!("{:02}:{:02}", n / 60, n % 60)
}
fn sequence(c: &PlanningCycle) -> String {
    c.days.iter().map(|d| d.as_deref().unwrap_or("-")).collect::<Vec<_>>().join(" ")
}
fn cycle(f: &Fields, key: &str) -> Result<PlanningCycle> {
    let anchor_date = civil(f.get(&format!("{key}.anchor")))?;
    let days = f.get(&format!("{key}.days")).split_whitespace().map(|s| (s != "-").then(|| s.to_owned())).collect();
    Ok(PlanningCycle { anchor_date, days })
}
pub(in crate::web) fn breaks(s: &str) -> Result<Option<Vec<PlanningBreak>>> {
    if s.is_empty() {
        return Ok(None);
    }
    let mut list = Vec::new();
    for spec in s.split_whitespace() {
        let (at, duration) = spec
            .split_once('/')
            .ok_or_else(|| invalid("Indiquez le début et la durée de chaque pause, par exemple 10:30/15."))?;
        let (at, day_offset) = at.strip_prefix('+').map_or((at, 0), |s| (s, 1));
        list.push(PlanningBreak {
            start_minute: minute(at)?,
            day_offset,
            duration_minutes: duration.parse().map_err(|_| invalid("Durée de pause invalide."))?,
        });
    }
    Ok(Some(list))
}
fn breaks_text(s: &PlanningSlot) -> String {
    s.planned_breaks
        .iter()
        .flatten()
        .map(|b| format!("{}{}/{}", if b.day_offset == 1 { "+" } else { "" }, time(b.start_minute), b.duration_minutes))
        .collect::<Vec<_>>()
        .join(" ")
}
fn weekdays(f: &Fields, key: &str) -> Result<Vec<i32>> {
    f.all(key).iter().map(|s| s.parse::<i32>().map_err(|_| invalid("Jour de semaine invalide."))).collect()
}
const LIMITS: [(&str, &str); 7] = [
    ("maxDayMinutes", "Durée maximale par jour en minutes"),
    ("maxAverageWeekMinutes", "Moyenne hebdomadaire maximale en minutes"),
    ("maxConsecutiveDays", "Jours consécutifs maximum"),
    ("minWeeklyRestMinutes", "Repos hebdomadaire minimum en minutes"),
    ("breakAfterMinutes", "Seuil de pause en minutes"),
    ("minBreakMinutes", "Durée minimale de pause en minutes"),
    ("changeNoticeDays", "Prévenance en jours"),
];
const SEVERITIES: [(&str, &str); 7] = [
    ("restSeverity", "Repos entre deux services"),
    ("weeklyHoursSeverity", "Durée hebdomadaire"),
    ("averageWeeklyHoursSeverity", "Moyenne hebdomadaire"),
    ("dayHoursSeverity", "Durée journalière"),
    ("consecutiveDaysSeverity", "Jours consécutifs"),
    ("weeklyRestSeverity", "Repos hebdomadaire"),
    ("breakSeverity", "Pause"),
];
pub(super) fn parse(f: &Fields) -> Result<TeamPlanningSettings> {
    if !f.get("settings").is_empty() {
        let value = serde_json::from_str(f.get("settings")).map_err(|_| invalid("Paramètres illisibles."))?;
        return decode_settings(value).map_err(domain);
    }
    let mut data = json!({
        "mode":f.get("mode"),"timezone":f.get("timezone"),"cycle":cycle(f,"cycle")?,
        "respectHolidays":f.enabled("respectHolidays"),"coverageWeekdays":weekdays(f,"coverageWeekdays")?,
        "coverageMode":f.get("coverageMode"),"minRestMinutes":f.number("minRestMinutes",0,2880)?,"maxWeekMinutes":f.number("maxWeekMinutes",60,10080)?
    });
    let mut slots = Vec::new();
    for i in 0..f.number("slotCount", 1, 9)? {
        let field = |k: &str| f.get(&format!("s{i}.{k}"));
        if field("code").is_empty() && field("label").is_empty() || f.enabled(&format!("s{i}.remove")) {
            continue;
        }
        let planned = breaks(field("breaks"))?;
        let rest = match &planned {
            None => f.number(&format!("s{i}.rest"), 0, 240)?,
            Some(list) => list
                .iter()
                .try_fold(0i32, |n, b| n.checked_add(b.duration_minutes))
                .ok_or_else(|| invalid("Pause trop longue."))?,
        };
        slots.push((
            i,
            PlanningSlot {
                code: field("code").into(),
                label: field("label").into(),
                start_minute: minute(field("from"))?,
                end_minute: minute(field("to"))?,
                end_day_offset: i32::from(f.enabled(&format!("s{i}.tomorrow"))),
                break_minutes: rest,
                planned_breaks: planned,
            },
        ));
    }
    data["slots"] = json!(slots.iter().map(|(_, s)| s).collect::<Vec<_>>());
    let mut positions = Vec::new();
    for i in 0..f.number("positionCount", 1, 21)? {
        let code = f.get(&format!("p{i}.code"));
        let label = f.get(&format!("p{i}.label"));
        if code.is_empty() && label.is_empty() || f.enabled(&format!("p{i}.remove")) {
            continue;
        }
        let mut minimum_by_slot = std::collections::BTreeMap::new();
        for (j, slot) in &slots {
            let key = format!("p{i}.min{j}");
            if !f.get(&key).is_empty() {
                minimum_by_slot.insert(slot.code.clone(), f.number(&key, 0, 200)?);
            }
        }
        positions.push(PlanningPosition {
            code: code.into(),
            label: label.into(),
            skill_ids: f.ids(&format!("p{i}.skill")),
            minimum_by_slot,
        });
    }
    data["positions"] = json!(positions);
    let mut named = Vec::new();
    for i in 0..f.number("cycleCount", 0, 21)? {
        let code = f.get(&format!("c{i}.code"));
        let label = f.get(&format!("c{i}.label"));
        if code.is_empty() && label.is_empty() || f.enabled(&format!("c{i}.remove")) {
            continue;
        }
        named.push(PlanningNamedCycle { code: code.into(), label: label.into(), cycle: cycle(f, &format!("c{i}"))? });
    }
    if !named.is_empty() {
        data["namedCycles"] = json!(named)
    }
    let mut overrides = Vec::new();
    for i in 0..f.number("overrideCount", 0, 201)? {
        let field = |k: &str| f.get(&format!("o{i}.{k}"));
        if field("start").is_empty() && field("end").is_empty() || f.enabled(&format!("o{i}.remove")) {
            continue;
        }
        let days = weekdays(f, &format!("o{i}.weekdays"))?;
        let partial = !field("from").is_empty() || !field("to").is_empty() || !field("tomorrow").is_empty();
        overrides.push(PlanningCoverageOverride {
            id: if field("id").is_empty() { Uuid::new_v4().simple().to_string() } else { field("id").to_owned() },
            start_date: civil(field("start"))?,
            end_date: civil(field("end"))?,
            weekdays: (!days.is_empty()).then_some(days),
            slot_code: field("slot").into(),
            position_code: field("position").into(),
            required: f.number(&format!("o{i}.required"), 0, 200)?,
            start_minute: partial.then(|| minute(field("from"))).transpose()?,
            end_minute: partial.then(|| minute(field("to"))).transpose()?,
            end_day_offset: partial.then(|| i32::from(f.enabled(&format!("o{i}.tomorrow")))),
        });
    }
    if !overrides.is_empty() {
        data["coverageOverrides"] = json!(overrides)
    }
    for (key, _) in LIMITS {
        if !f.get(key).is_empty() {
            data[key] = json!(f.number(key, 0, 10080)?)
        }
    }
    for (key, _) in SEVERITIES {
        if !f.get(key).is_empty() {
            data[key] = json!(f.get(key))
        }
    }
    decode_settings(data).map_err(domain)
}
fn days(name: &str, values: &[i32]) -> Markup {
    html! {div.checks{@for (i,label) in ["Lun","Mar","Mer","Jeu","Ven","Sam","Dim"].iter().enumerate(){
       label{input type="checkbox" name=(name) value=(i+1) checked[values.contains(&(i as i32+1))]; " "(label)}
    }}}
}
fn cycle_form(key: &str, c: Option<&PlanningCycle>) -> Markup {
    html! {
        label{"Premier jour du cycle" input type="date" name=(format!("{key}.anchor")) value=[c.map(|c|c.anchor_date.to_string())];}
        label{"Séquence des créneaux" input name=(format!("{key}.days")) value=[c.map(sequence)] placeholder="AM AM PM PM - -";}
    }
}
pub(super) fn form(
    team: &str,
    head: i32,
    effective: NaiveDate,
    s: &TeamPlanningSettings,
    skills: &[(String, String)],
) -> Markup {
    let data = json!(s);
    let slots = (s.slots.len() + 1).clamp(3, 8);
    let positions = s.positions.len() + usize::from(s.positions.len() < 20);
    let cycles = s.named_cycles.as_deref().unwrap_or_default();
    let rules = s.coverage_overrides.as_deref().unwrap_or_default();
    html! {form method="post" action=(route(team)){
        input type="hidden" name="expectedVersion" value=(head);
        input type="hidden" name="action" value="revision";
        div.presets.roster-base hidden{
            div.roster-title{(icons::icon("Building2")) div{
                small{"01 · Choisir une base"}
                h3{"Une organisation adaptée à l’équipe"}
            }}
            p{"Choisissez un exemple, vérifiez ses changements puis appliquez-le au formulaire. Vous pourrez ajuster les horaires et les repos avant d’enregistrer."}
            button.secondary type="button" data-preset="office"{(icons::icon("Building2"))"Bureau"}
            button.secondary type="button" data-preset="2x8"{(icons::icon("Sunrise"))"Exemple 2×8"}
            button.secondary type="button" data-preset="3x8"{(icons::icon("Moon"))"Exemple 3×8"}
            div.confirm-preset hidden{
                p{}
                button type="button" data-confirm="apply"{"Appliquer au formulaire"}
                button.secondary type="button" data-confirm="cancel"{"Annuler"}
            }
            p.preset-result role="status"{}
        }
        div.roster-mode{
        label{"Applicable à partir du" input type="date" name="effectiveFrom" value=(effective.to_string()) required;}
        label{"Organisation" select name="mode"{
            option value="OFFICE" selected[s.mode==PlanningMode::Office]{"Bureau · rythme individuel"}
            option value="CYCLE" selected[s.mode==PlanningMode::Cycle]{"Cycle tournant"}
        }}
        label{"Fuseau de l’équipe" input name="timezone" value=(&s.timezone) required;}
        }
        details id="horaires" aria-label="Créneaux et pauses" open{
            summary{div.roster-title{(icons::icon("Clock3")) div{small{"02 · Définir les horaires"}h3{"Créneaux de travail"}}}}
            p.office-hint{"Définissez séparément matin et après-midi (frontière à midi). Le rythme individuel choisit les demi-journées travaillées."}
            input type="hidden" name="slotCount" value=(slots);
            @for i in 0..slots{
                @let slot=s.slots.get(i);
                fieldset data-slot=(i){legend{@if let Some(row)=slot{"Créneau "(&row.code)}@else{"Nouveau créneau"}}
                  label.slot-label{"Libellé" input name=(format!("s{i}.label")) value=[slot.map(|s|&s.label)] maxlength="60";}
                  label{"Début" input type="time" name=(format!("s{i}.from")) value=[slot.map(|s|time(s.start_minute))];}
                  label{"Fin" input type="time" name=(format!("s{i}.to")) value=[slot.map(|s|time(s.end_minute))];}
                  label.slot-end{"Jour de fin" select name=(format!("s{i}.tomorrow")){
                    option value="0"{"Même jour"}
                    option value="1" selected[slot.is_some_and(|s|s.end_day_offset==1)]{"Lendemain"}
                  }}
                  label{"Pause (minutes)" input type="number" min="0" max="240" name=(format!("s{i}.rest")) value=(slot.map_or(0,|s|s.break_minutes));}
                  fieldset.slot-breaks{
                      legend{"Pauses prévisionnelles horodatées"}
                      p{"Une pause horodatée retire la personne de la couverture pendant cette plage. Sans plage, seule la durée globale est déduite des heures."}
                      label{"Détail des pauses" input name=(format!("s{i}.breaks")) value=[slot.map(breaks_text)] placeholder="10:30/15 15:00/10";}
                      small{"Séparez les pauses par un espace. Exemple pour deux pauses de 15 et 10 minutes à 10 h 30 et 15 h, saisissez 10:30/15 15:00/10."}
                  }
                  label.slot-code{"Code" input name=(format!("s{i}.code")) value=[slot.map(|s|&s.code)];}
                  @if slot.is_some(){label{input type="checkbox" name=(format!("s{i}.remove"));" Retirer le créneau"}}
                }
            }
        }
        label{input type="checkbox" name="respectHolidays" checked[s.respect_holidays];" Respecter les jours fériés"}
        p{"Pour ajouter une ligne, renseignez les champs vides en fin de liste. Les lignes vierges sont ignorées."}
        details{summary{"Cycles"}p{"Un code par jour, séparé par un espace. Un tiret indique un repos."}
            fieldset{legend{"Cycle par défaut"}(cycle_form("cycle",Some(&s.cycle)))}
            input type="hidden" name="cycleCount" value=((cycles.len()+1).min(20));
            @for i in 0..(cycles.len()+1).min(20){
                @let c=cycles.get(i);
                fieldset{legend{@if c.is_some(){"Cycle nommé"}@else{"Nouveau cycle"}}
                   label{"Code" input name=(format!("c{i}.code")) value=[c.map(|c|&c.code)];}
                   label{"Nom" input name=(format!("c{i}.label")) value=[c.map(|c|&c.label)];}
                   (cycle_form(&format!("c{i}"),c.map(|c|&c.cycle)))
                   @if c.is_some(){label{input type="checkbox" name=(format!("c{i}.remove"));" Retirer le cycle"}}
                }
            }
        }
        details.position-settings{summary{"Postes et effectifs"}
            input type="hidden" name="positionCount" value=(positions);
            @for i in 0..positions{
                @let p=s.positions.get(i);
                fieldset{legend{@if let Some(p)=p{(&p.label)}@else{"Nouveau poste"}}
                   label{"Code" input name=(format!("p{i}.code")) value=[p.map(|p|&p.code)];}
                   label{"Nom du poste" input name=(format!("p{i}.label")) value=[p.map(|p|&p.label)];}
                   @for j in 0..slots{
                      @let slot=s.slots.get(j);
                      label{"Minimum pour " span data-minimum=(format!("p{i}.min{j}")){(slot.map_or("le nouveau créneau",|s|&s.label))} input type="number" min="0" max="200" name=(format!("p{i}.min{j}")) value=[slot.and_then(|s|p?.minimum_by_slot.get(&s.code))];}
                   }
                   @if !skills.is_empty(){p{"Compétences requises"}}
                   @for (id,name) in skills{
                       label{input type="checkbox" name=(format!("p{i}.skill")) value=(id) checked[p.is_some_and(|p|p.skill_ids.contains(id))];" "(name)}
                   }
                   @if p.is_some(){label{input type="checkbox" name=(format!("p{i}.remove"));" Retirer le poste"}}
                }
            }
        }
        details id="besoins"{summary{"Besoins de couverture"}
           (days("coverageWeekdays",&s.coverage_weekdays))
           label{"Couverture insuffisante" select name="coverageMode"{
             option value="WARN" selected[s.coverage_mode==PlanningCoverageMode::Warn]{"Avertir"}
             option value="BLOCK" selected[s.coverage_mode==PlanningCoverageMode::Block]{"Bloquer"}
           }}
           input type="hidden" name="overrideCount" value=((rules.len()+1).min(200));
           @for i in 0..(rules.len()+1).min(200){
               @let rule=rules.get(i);
               fieldset{legend{@if rule.is_some(){"Besoin daté"}@else{"Nouveau besoin daté"}}
                 input type="hidden" name=(format!("o{i}.id")) value=[rule.map(|r|&r.id)];
                 label{"Du" input type="date" name=(format!("o{i}.start")) value=[rule.map(|r|r.start_date.to_string())];}
                 label{"Au" input type="date" name=(format!("o{i}.end")) value=[rule.map(|r|r.end_date.to_string())];}
                 (days(&format!("o{i}.weekdays"),rule.and_then(|r|r.weekdays.as_deref()).unwrap_or_default()))
                 label{"Code du créneau" input name=(format!("o{i}.slot")) value=[rule.map(|r|&r.slot_code)];}
                 label{"Code du poste" input name=(format!("o{i}.position")) value=[rule.map(|r|&r.position_code)];}
                 label{"Effectif requis" input type="number" min="0" max="200" name=(format!("o{i}.required")) value=[rule.map(|r|r.required)];}
                 label{"Heure de début facultative" input type="time" name=(format!("o{i}.from")) value=[rule.and_then(|r|r.start_minute).map(time)];}
                 label{"Heure de fin facultative" input type="time" name=(format!("o{i}.to")) value=[rule.and_then(|r|r.end_minute).map(time)];}
                 label{input type="checkbox" name=(format!("o{i}.tomorrow")) checked[rule.is_some_and(|r|r.end_day_offset==Some(1))];" Fin le lendemain"}
                 @if rule.is_some(){label{input type="checkbox" name=(format!("o{i}.remove"));" Retirer le besoin"}}
               }
           }
        }
        details{summary{"Durée du travail"}
           label{"Repos entre services en minutes" input type="number" name="minRestMinutes" required value=(s.min_rest_minutes);}
           label{"Maximum hebdomadaire en minutes" input type="number" name="maxWeekMinutes" required value=(s.max_week_minutes);}
           @for (k,label) in LIMITS{label{(label) input type="number" name=(k) value=[data[k].as_i64()];}}
           @for (k,label) in SEVERITIES{label{(label) select name=(k){
              option value=""{"Réglage par défaut"}
              option value="WARN" selected[data[k]=="WARN"]{"Avertir"}
              option value="BLOCK" selected[data[k]=="BLOCK"]{"Bloquer"}
           }}}
        }
        button{"Enregistrer une nouvelle révision"}
    }}
}
