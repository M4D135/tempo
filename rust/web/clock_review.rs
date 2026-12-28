use super::*;
use crate::{attendance_review::*, attendance_time::attendance_marker_label};
use maud::{Markup, html};

fn label(s: AttendanceReviewType) -> &'static str {
    use AttendanceReviewType::*;
    match s {
        PendingCorrection => "Correction en attente",
        OpenSession => "Sortie à vérifier",
        LongSession => "Journée très longue",
        Incomplete => "Journée incohérente",
        NoPunch => "Prévu sans pointage",
        DurationVariance => "Écart de durée",
        SourceError => "Sources à vérifier",
        WorkingTime => "Repère de durée du travail",
    }
}

fn description(s: AttendanceReviewType) -> &'static str {
    use AttendanceReviewType::*;
    match s {
        PendingCorrection => "Une proposition attend votre décision. Les pointages d’origine sont conservés.",
        OpenSession => "Une entrée ou une pause reste ouverte. Vérifiez le planning et l’heure de fin.",
        LongSession => "Plus de 14 heures ont été enregistrées. Vérifiez si une sortie a été pointée en retard.",
        Incomplete => "Les entrées, les pauses et les sorties ne s’enchaînent pas correctement.",
        NoPunch => "Le service publié est terminé. L’absence de pointage ne suffit pas à établir une absence.",
        DurationVariance => {
            "Le temps enregistré dépasse la tolérance d’écart au planning, après déduction des absences confirmées."
        }
        SourceError => {
            "La journée ne peut pas être calculée de façon fiable. Consultez le détail avec un administrateur."
        }
        WorkingTime => "Vérifiez les durées de travail et les repos dans leur contexte avant de valider la journée.",
    }
}

fn key(v: impl serde::Serialize) -> String {
    json!(v).as_str().unwrap_or_default().into()
}

fn minutes(value: f64) -> String {
    let seconds = (value.abs() * 60.).floor() as u64;
    if value != 0. && seconds == 0 {
        return "moins de 1 s".to_owned();
    }
    let hm = format!("{} h {:02}", seconds / 3600, seconds / 60 % 60);
    match seconds % 60 {
        0 => hm,
        s => format!("{hm} min {s:02} s"),
    }
}

fn marker_text(marker: &crate::attendance_time::AttendanceMarker) -> String {
    use crate::attendance_time::AttendanceMarkerCode::*;
    let time = minutes(marker.minutes);
    let measure = match marker.code {
        LongDay => format!("{time} enregistrées"),
        NoBreak => format!("séquence de {time}"),
        ShortRest => format!("{time} mesurées"),
        LongWeek => marker
            .week_start
            .map_or_else(|| time.clone(), |d| format!("{time} connues depuis le lundi {}", d.format("%d/%m"))),
    };
    format!("{} · {measure}", attendance_marker_label(marker.code))
}

pub(super) fn panel(q: &timestatement::ReviewQueueResult, as_of: &str) -> Markup {
    let team = &q.team_id;
    let filters = &q.filters;
    let result = &q.paginated;
    let href = |page: usize| {
        format!(
            "/equipe-maintenant?teamId={}&reviewFrom={}&reviewTo={}&reviewType={}&reviewQuery={}&reviewPage={page}#pointages-a-examiner",
            clocking::url_encode(team),
            filters.from,
            filters.to,
            key(filters.review_type),
            clocking::url_encode(&filters.query)
        )
    };
    html! {
        section id="pointages-a-examiner" aria-labelledby="review-title"{
            @let guides=crate::attendance_time::ATTENDANCE_WORKING_TIME_GUIDES;
            h2 id="review-title"{(icons::icon("ClipboardList"))"Pointages à examiner"}
            p{(&q.team_name)" · du "(filters.from.format("%d/%m/%Y"))" au "(filters.to.format("%d/%m/%Y"))". Les services encore en cours au planning ne sont pas signalés comme sorties à vérifier."}
            p.review-guides{
                "Repères de durée du travail : journée de plus de "(guides.max_day_minutes/60)" h, "
                (guides.break_due_minutes/60)" h de travail sans pause de "(guides.min_break_minutes)" min, repos de moins de "
                (guides.min_rest_minutes/60)" h, semaine de plus de "(guides.max_week_minutes/60)" h. "
                "Ce sont des aides à l’examen, calculées sur les pointages terminés ; elles ne bloquent aucune validation."
            }
            @if q.exports_enabled{
                p.review-export{
                    a href=(format!("/api/v1/exports/pointage?teamId={}&from={}&to={}",clocking::url_encode(team),filters.from,filters.to)){
                        (icons::icon("FileDown"))"Exporter le décompte de la période (.csv)"
                    }
                }
            }
            form method="get" action="/equipe-maintenant#pointages-a-examiner"{
                input type="hidden" name="teamId" value=(team);
                label{"Début de la période" input type="date" name="reviewFrom" value=(filters.from) max=(q.today) required;}
                label{"Fin de la période" input type="date" name="reviewTo" value=(filters.to) max=(q.today) required;}
                label{"Motif de vérification" select name="reviewType"{
                    option value="ALL"{"Tous les motifs"}
                    @for kind in ATTENDANCE_REVIEW_TYPES{
                        option value=(key(kind)) selected[key(kind)==key(filters.review_type)]{(label(kind))" ("(result.counts.get(&kind).copied().unwrap_or_default())")"}
                    }
                }}
                label{"Nom dans la file" input type="search" name="reviewQuery" maxlength="100" placeholder="Nom ou prénom" value=(&filters.query);}
                button.secondary{"Examiner la période"}
            }
            p.review-info{
                "Période limitée à 31 jours. "(q.checked_days)" journée"@if q.checked_days>1{"s"}" avec sources examinée"@if q.checked_days>1{"s"}
                ". Les validations dont les sources sont inchangées sont retirées de cette file. Vos propres journées sont confiées à un autre responsable."
            }
            div.review-total{
                strong{(result.total)" journée"@if result.total>1{"s"}" à examiner"}
                span{"Les compteurs des motifs suivent la période et la recherche par nom."}
            }
            @if result.rows.is_empty(){
                p.review-empty{"Aucune journée à examiner pour cette période et ces filtres."}
            }@else{
                ul.review-rows{
                    @for r in &result.rows{
                        li.review-row{
                            div.review-person{
                                h3{(&r.name)}
                                p{"Service du "(r.work_date.format("%d/%m/%Y"))}
                                p.review-zone{(&r.time_zone)}
                            }
                            div.review-detail{
                                span.review-pill .review-pill-info[matches!(r.review_type,AttendanceReviewType::PendingCorrection)]{
                                    strong{(label(r.review_type))}
                                }
                                p{(description(r.review_type))}
                                @if !matches!(r.review_type,AttendanceReviewType::PendingCorrection|AttendanceReviewType::SourceError){
                                    p.review-details{
                                        @if let Some(ms)=r.worked_milliseconds{
                                            "Enregistré : "(minutes(ms as f64/60000.))
                                            @if matches!(r.review_type,AttendanceReviewType::OpenSession){" · segments terminés uniquement"}
                                            ". "
                                        }
                                        @if let Some(n)=r.expected_minutes{"Prévu : "(minutes(n))". "}@else{"Aucun prévu publié. "}
                                        @if let Some(d)=r.delta_minutes{
                                            "Écart : "(if d<0.{"−"}else{"+"})(minutes(d))". Tolérance : "(r.tolerance_minutes)" min."
                                        }
                                    }
                                }
                                @if !r.markers.is_empty(){
                                    div.review-markers role="group" aria-label="Repères de durée du travail"{
                                        p{"Repères de durée du travail"}
                                        @for m in &r.markers{p{(marker_text(m))}}
                                        p.review-markers-note{"Aides non bloquantes : un accord collectif peut prévoir d’autres limites."}
                                    }
                                }
                                @if r.corrected{p.review-details{"Calcul issu de la correction approuvée et des pointages ultérieurs."}}
                                @if r.previous_approval{p.review-changed{"Une validation existe, mais ses sources ont changé ou une nouvelle correction est en attente."}}
                            }
                            a.review-action href=(punches::person_link(team,&r.work_date.to_string(),&r.user_id)){"Examiner la journée"}
                        }
                    }
                }
            }
            @if result.pages>1{
                nav.review-pagination aria-label="Pages des pointages à examiner"{
                    @if result.page>1{a href=(href(result.page-1)){(icons::icon("ArrowLeft"))"Précédente"}}@else{span{}}
                    span{"Page "(result.page)" sur "(result.pages)" · "(result.total)" journées"}
                    @if result.page<result.pages{a href=(href(result.page+1)){"Suivante"(icons::icon("ArrowRight"))}}@else{span{}}
                }
            }
            p.review-info{
                "Lecture seule · "(as_of)" · "(&q.time_zone)". Durées affichées à la seconde écoulée ; les écarts sont calculés à la précision des sources. Les corrections se proposent et se valident dans le détail de la journée."
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::minutes;

    #[test]
    fn review_uses_elapsed_whole_seconds() {
        assert_eq!(minutes(-0.005), "moins de 1 s");
        assert_eq!(minutes(0.), "0 h 00");
        assert_eq!(minutes(61.125), "1 h 01 min 07 s");
        assert_eq!(minutes(-90.5), "1 h 30 min 30 s");
    }
}
