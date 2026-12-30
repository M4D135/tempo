use super::*;
fn file() -> Markup {
    html! {label{"Classeur Excel (.xlsx)" input type="file" name="file" required accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";}}
}
pub(super) fn page() -> Response {
    pages::layout(
        "Import du planning",
        html! {
            (crate::web::pages::back_to_admin())h1{"Import du planning (Excel)"}
            p{"Reprise initiale : les personnes et les absences d’un planning en blocs mensuels, avec aperçu avant enregistrement."}
            section.record.workbook.plan-import{
                h2{"Choisir le planning"}
                p{"Un classeur Excel (.xlsx) en blocs mensuels : pour chaque mois, une ligne d’en-tête (le mois en colonne A, puis les jours 1, 2… chacun sur deux colonnes, matin et après-midi), puis une ligne par personne avec son nom en colonne A. Une absence est une cellule vide colorée, ou un code que vous associerez à un type d’absence ; les lettres d’affectation (M, F…) signifient « présent »."}
                p{"Cet import sert à la reprise initiale d’un planning tenu sous Excel ; ensuite, les absences se posent et se valident dans Tempo. Rien n’est enregistré avant l’aperçu et votre confirmation, et une absence déjà présente n’est jamais recréée."}
                form.import method="post" action=(PATH) enctype="multipart/form-data"{
                    (file())
                    button name="action" value="inspect"{"Lire le classeur"}
                    details{
                        summary{"Options d’import"}
                        label{"Année si elle manque dans le classeur" input type="number" min="2000" max="2100" name="year";}
                        p{"5 Mo au maximum. Gardez cette page ouverte pour réutiliser le classeur jusqu’à la confirmation."}
                        p{"Les absences reprises sont déjà approuvées. Aucun solde ne sera débité. Les formules et la mise en forme conditionnelle sont ignorées."}
                    }
                }
            }
        },
        true,
    )
}
fn source(index: usize, year: Option<i32>, hash: &str) -> Markup {
    html! {input type="hidden" name="sheet" value=(index);input type="hidden" name="fileHash" value=(hash);
    @if let Some(y)=year{input type="hidden" name="year" value=(y);}}
}
fn options(c: &Choices, selected: Option<&str>) -> Markup {
    html! {@for (id,code,label,balance) in &c.types{
        option value=(id) selected[selected==Some(id)]{(code)" · "(label)@if *balance{" (sans débit à la reprise)"}}
    }}
}
fn issues(items: &[GridIssue], count: usize) -> Markup {
    html! {@if count>0{details{summary{(count)" point(s) à vérifier"}ul{@for i in items.iter().take(300){li{"Ligne "(i.row)" — "(&i.message)}}} @if count>300{p{"Les 300 premiers sont affichés."}}}}}
}
pub(super) fn inspect(sheets: &[ExcelSheet], c: &Choices, year: Option<i32>, hash: &str) -> Response {
    let default = c.types.iter().find(|t| t.1 == "CP").or_else(|| c.types.first()).map(|t| t.0.as_str());
    pages::layout(
        "Feuilles du planning",
        html! {
            h1{"Choisir une feuille et ses correspondances"}
            @if default.is_none(){p{"Créez un type d’absence actif avant de continuer."}}
            @for (i,s) in sheets.iter().enumerate(){
                h2{(&s.name)}
                @if s.conditional_formatting_ignored==Some(true){p{"Les couleurs conditionnelles de cette feuille sont ignorées."}}
                @match read_planning_grid(s,year){
                    Err(e)=>p{(e.message)},
                    Ok(g)=>{
                        @let first=g.months.iter().map(|m|&m.month).min();
                        @let last=g.months.iter().map(|m|&m.month).max().and_then(|d|d.parse::<NaiveDate>().ok()).and_then(|d|d.checked_add_months(chrono::Months::new(1))).and_then(|d|d.pred_opt());
                        p{(g.months.len())" mois · "(g.people.len())" personne(s)"}
                        (issues(&g.issues,g.issues.len()))
                        form.form.import method="post" action=(PATH) enctype="multipart/form-data"{
                            (source(i,year,hash))
                            label{"Du" input type="date" name="from" required value=[first];}
                            label{"Au" input type="date" name="to" required value=[last];}
                            label{"Type pour les cellules colorées" select name="defaultLeaveTypeId" required{(options(c,default))}}
                            @for color in &g.colors{
                                label{input type="checkbox" name="absenceColors" value=(&color.color)
                                checked[color.empty_count>0 && color.color!="FFFFFF" && color.weekend_count*10<color.count*9];
                                "Couleur #"(&color.color)" · "(color.count)" cases, dont "(color.empty_count)" vides et "(color.weekend_count)" le week-end"}
                            }
                            @for (i,item) in g.codes.iter().enumerate(){
                                @let matched=c.types.iter().find(|t|normalize_code(&t.1)==item.code).map(|t|t.0.as_str());
                                label{(&item.code)" ("(item.count)")" select name=(format!("code{i}")){option value=""{"Ignorer"} (options(c,matched))}}
                            }
                            p{"Tempo reprend la couleur du membre si ses demi-journées d’absence vides et travaillées ont une seule couleur sélectionnée. L’aperçu indique les changements."}
                            label{input type="checkbox" name="preserveColors"; "Conserver les couleurs des comptes existants"}
                            label{input type="checkbox" name="createMissing"; "Créer les comptes manquants avec le profil employé"}
                            label{"Équipe des nouveaux comptes" select name="teamId"{option value=""{"Aucune"}@for (id,name) in &c.teams{option value=(id) selected[c.teams.len()==1]{(name)}}}}
                            details{summary{"Écarter des personnes"}@for p in &g.people{label{input type="checkbox" name="excluded" value=(&p.key);(&p.name)}}}
                            (file())button name="action" value="preview"{"Calculer l’aperçu"}
                        }
                    }
                }
            }
            a href=(PATH){"Changer de fichier"}
        },
        true,
    )
}
pub(super) fn preview(b: &Batch, built: &Built) -> Response {
    let m = &b.mapping;
    let p = &built.plan;
    let t = &p.totals;
    pages::layout(
        "Aperçu du planning",
        html! {
            h1{"Aperçu de la reprise"}p{(&b.sheet)" · du "(&m.from)" au "(&m.to)}
            p{(t.created)" compte(s) à créer · "(t.existing)" reconnu(s) · "(t.skipped)" personne(s) écartée(s)"}
            p{(built.colors.len())" couleur(s) de profil à reprendre"}
            p{(t.requests)" absence(s) à enregistrer, soit "(t.halves as f64/2.)" jour(s). Aucun débit de solde."}
            p{"Demi-journées déjà présentes dans TEMPO — "(t.already_in_tempo)". Hors planning — "(t.tempo_only)". Non travaillées — "(t.non_worked_ignored)". Incertaines — "(t.uncertain)"."}
            (issues(&p.issues,p.issue_count))
            @for person in &p.people{details{
                summary{(&person.name)" · "@match &person.decision{
                    PersonDecision::Existing{..}=>"Compte existant",
                    PersonDecision::New{email}=>{"Nouveau compte " (email)},
                    PersonDecision::Ambiguous{candidates}=>{(candidates)" correspondances, personne ignorée"},
                    PersonDecision::Unknown=>"Compte introuvable",
                    PersonDecision::Excluded=>"Exclu",
                }" · "(person.requests.len())" absence(s)"
                    @if let Some((old,color))=built.colors.get(&person.key){
                        " · Couleur "@if let Some(before)=old{code{(before)}" → "} code{(color)}
                    }
                }
                ul{@for r in &person.requests{
                    li{(built.choices.types.iter().find(|t|t.0==r.leave_type_id).map(|t|t.2.as_str()).unwrap_or("—"))" du "(&r.start_date)
                        @if r.start_part==DayPart::Afternoon{" après-midi"}" au "(&r.end_date)@if r.end_part==DayPart::Morning{" matin"}" · "(r.halves as f64/2.)" j"}
                }}
            }}
            @if t.created+t.requests>0 || !built.colors.is_empty(){
                form.form.import method="post" action=(PATH) enctype="multipart/form-data"{
                    (source(b.index,b.year,&b.digest))
                    input type="hidden" name="fingerprint" value=(&built.fingerprint);
                    input type="hidden" name="defaultLeaveTypeId" value=(&m.default_leave_type_id);
                    input type="hidden" name="from" value=(&m.from);input type="hidden" name="to" value=(&m.to);
                    @if let Some(team)=&b.team{input type="hidden" name="teamId" value=(team);}
                    @if b.preserve_colors{input type="hidden" name="preserveColors" value="1";}
                    @if m.create_missing{input type="hidden" name="createMissing" value="1";}
                    @for color in &m.absence_colors{input type="hidden" name="absenceColors" value=(color);}
                    @for key in &m.excluded{input type="hidden" name="excluded" value=(key);}
                    @for (i,k) in b.grid.codes.iter().enumerate(){
                        @if let Some(Some(id))=m.code_types.get(&k.code){input type="hidden" name=(format!("code{i}")) value=(id);}
                    }
                    (file())button name="action" value="apply"{"Confirmer la reprise sans débit"}
                }
            }@else{p{"Rien à enregistrer."}}
            a href=(PATH){"Recommencer"}
        },
        true,
    )
}
pub(super) fn receipt(built: &Built, credentials: &BTreeMap<String, Credential>) -> Response {
    let p = &built.plan;
    pages::layout(
        "Reprise enregistrée",
        html! {
            h1{"Reprise enregistrée"}p{(p.totals.requests)" absence(s) enregistrée(s), "(credentials.len())" compte(s) créé(s)."}p{(built.colors.len())" couleur(s) de profil reprise(s)."}
            @if !credentials.is_empty(){
                p{"Transmettez les mots de passe provisoires par un canal sécurisé. Ils ne seront affichés qu’une fois."}
                table{thead{tr{th{"Nom"}th{"Identifiant"}th{"Accès provisoire"}}}tbody{@for person in &p.people{
                    @if let PersonDecision::New{email}=&person.decision{tr{td{(&person.name)}td{(email)}td{code{(&credentials[email].temporary)}}}}
                }}}
            }
            a href="/calendrier"{"Ouvrir le calendrier"}
        },
        true,
    )
}
