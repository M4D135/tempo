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

pub(super) fn panel(
    team: &str,
    team_name: &str,
    filters: &AttendanceReviewFilters,
    result: &PaginatedAttendanceReview,
    checked: usize,
    exports: bool,
) -> Markup {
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
            p{(team_name)" · du "(filters.from.format("%d/%m/%Y"))" au "(filters.to.format("%d/%m/%Y"))". Les services encore en cours au planning ne sont pas signalés comme sorties à vérifier."}
            p.review-guides{
                "Repères de durée du travail pour une journée de plus de "(guides.max_day_minutes/60)" h, "
                (guides.break_due_minutes/60)" h de travail sans pause de "(guides.min_break_minutes)" min, un repos de moins de "
                (guides.min_rest_minutes/60)" h ou une semaine de plus de "(guides.max_week_minutes/60)" h. "
                "Ces aides à l’examen sont calculées sur les pointages terminés et ne bloquent aucune validation."
            }
            form method="get" action="/equipe-maintenant#pointages-a-examiner"{
                input type="hidden" name="teamId" value=(team);
                label{"Du" input type="date" name="reviewFrom" value=(filters.from) required;}
                label{"Au" input type="date" name="reviewTo" value=(filters.to) required;}
                label{"Motif" select name="reviewType"{
                    option value="ALL"{"Tous · "(result.searched_total)}
                    @for kind in ATTENDANCE_REVIEW_TYPES{
                        option value=(key(kind)) selected[key(kind)==key(filters.review_type)]{(label(kind))" · "(result.counts.get(&kind).copied().unwrap_or_default())}
                    }
                }}
                label{"Personne" input type="search" name="reviewQuery" maxlength="100" value=(&filters.query);}
                button{"Examiner les journées"}
            }
            @if exports{
                p{a href=(format!("/api/v1/exports/pointage?teamId={}&from={}&to={}",clocking::url_encode(team),filters.from,filters.to)){"Décompte de toute l’équipe (.csv)"}}
            }
            p{(checked)" journées examinées · "(result.total)" résultats"}
            @if result.rows.is_empty(){p{"Aucune journée à examiner dans cette sélection."}}
            @for r in &result.rows{
                article{
                    h3{a href=(punches::person_link(team,&r.work_date.to_string(),&r.user_id)){(&r.name)" · "(pages::date_fr(&r.work_date.to_string()))}}
                    strong{(label(r.review_type))}
                }
                p{(description(r.review_type))}
                @if !matches!(r.review_type,AttendanceReviewType::PendingCorrection|AttendanceReviewType::SourceError){
                    p{
                        @if let Some(ms)=r.worked_milliseconds{"Enregistré "(punches::duration(ms))" "}
                        @if let Some(n)=r.expected_minutes{" · Prévu "(punches::duration((n*60000.).round() as i64))}
                        @if let Some(d)=r.delta_minutes{" · Écart "(format!("{d:+.0}"))" min"}
                    }
                }
                @if !r.markers.is_empty(){ul{@for m in &r.markers{li{(attendance_marker_label(m.code))" · "(format!("{:.0}",m.minutes))" min"}}}}
            }
            @if result.pages>1{
                article{
                    @if result.page>1{a href=(href(result.page-1)){"Précédente"}}
                    span{"Page "(result.page)" sur "(result.pages)}
                    @if result.page<result.pages{a href=(href(result.page+1)){"Suivante"}}
                }
            }
        }
    }
}
