#!/bin/sh
# Contrôle de convergence du profil web TEMPO. Aucune mutation du cluster.
set -eu
export LC_ALL=C
ns=${1:-}
case "$ns" in ""|*[!a-z0-9-]*|-*|*-) ns=;; esac
if [ "$#" -ne 1 ] || [ -z "$ns" ] || [ "${#ns}" -gt 63 ]; then
    echo 'Usage : sh verifier-web-ha.sh ESPACE_KUBERNETES' >&2
    exit 2
fi
# Sélectionner une seule fois le contexte pour toute la série de lectures.
ctx=$(kubectl config current-context)
[ -n "$ctx" ] || exit 2
printf 'Contexte %s, espace %s\n' "$ctx" "$ns"
read_tempo() {
    kubectl --context="$ctx" -n "$ns" --request-timeout=30s get "$@"
}
fail_tempo() { printf '%s\n' "$1" >&2; exit 1; }
objects=$(read_tempo deployment.apps/tempo-web poddisruptionbudget.policy/tempo-web \
    persistentvolumeclaim/tempo-uploads-ha service/tempo-web \
    -o 'go-template={{range .items}}{{if eq .kind "Deployment"}}D {{.metadata.generation}} {{.status.observedGeneration}} {{.spec.replicas}} {{.status.updatedReplicas}} {{.status.readyReplicas}} {{.status.availableReplicas}} {{.status.replicas}} {{range .spec.template.spec.volumes}}{{if eq .name "uploads"}}{{.persistentVolumeClaim.claimName}}{{end}}{{end}}{{else if eq .kind "PodDisruptionBudget"}}B {{.metadata.generation}} {{.status.observedGeneration}} {{.spec.minAvailable}} {{.status.currentHealthy}} {{.status.expectedPods}} {{.spec.selector.matchLabels.app}}{{else if eq .kind "PersistentVolumeClaim"}}V {{.status.phase}} {{range .status.accessModes}}{{.}} {{end}}{{else if eq .kind "Service"}}S {{.spec.selector.app}}{{end}}{{"\n"}}{{end}}')
printf '%s\n' "$objects" | awk '
 $1=="D" && $2+0>0 && $2==$3 && $4==3 && $5==3 && $6==3 && $7==3 && $8==3 && $9=="tempo-uploads-ha" {d++}
 $1=="B" && $2+0>0 && $2==$3 && $4==2 && $5==3 && $6==3 && $7=="tempo-web" {b++}
 $1=="V" && $2=="Bound" {for(i=3;i<=NF;i++) if($i=="ReadWriteMany") v++}
 $1=="S" && $2=="tempo-web" {s++}
 END {
   if (d!=1) print "Vérifier le Deployment, sa génération, ses trois réplicas et son volume."
   if (b!=1) print "Vérifier le budget, son sélecteur et ses trois pods sains."
   if (v!=1) print "Vérifier le PVC tempo-uploads-ha lié en ReadWriteMany."
   if (s!=1) print "Vérifier le sélecteur du Service tempo-web."
   exit !(d==1 && b==1 && v==1 && s==1)
 }' || fail_tempo 'Profil incomplet ou encore en convergence.'
pods=$(read_tempo pods -l app=tempo-web -o 'go-template={{range .items}}P {{.metadata.uid}} {{.spec.nodeName}} {{.status.phase}} {{if .metadata.deletionTimestamp}}deleting{{else}}{{range .status.conditions}}{{if eq .type "Ready"}}{{.status}}{{end}}{{end}}{{end}}{{"\n"}}{{end}}')
targets=$(read_tempo endpointslices.discovery.k8s.io -l kubernetes.io/service-name=tempo-web \
   -o 'go-template={{range .items}}{{range .endpoints}}{{if and .conditions.ready (not .conditions.terminating)}}E {{.targetRef.uid}} {{.targetRef.kind}}{{"\n"}}{{end}}{{end}}{{end}}')
printf '%s\n%s\n' "$pods" "$targets" | awk '
 $1=="P" {n++; if (NF!=5 || $4!="Running" || $5!="True" || $3=="<no" || seen[$3]++ || known[$2]++) bad=1}
 $1=="E" {if (NF!=3 || $3!="Pod" || !($2 in known)) bad=1; matched[$2]=1}
 END {
   for(i in known) if (!(i in matched)) bad=1
   exit (bad || n!=3)
 }' || fail_tempo 'Attendu : trois pods prêts sur trois nœuds distincts et les trois cibles prêtes du Service.'
echo 'Profil web convergé. Vérifier séparément le quorum, PostgreSQL, le stockage, HTTPS et les parcours.'
