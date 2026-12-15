import { createRequire } from 'node:module';
// Variante Compose avec un seul planificateur. Le calendrier du produit fait foi.
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
const app = createRequire(process.cwd() + '/package.json');
const { TRACKED_JOBS, JOB_SCHEDULES, parseOnCalendar, previousOccurrence } =
  app('./src/server/domain/job-schedule.ts');
const actifs = new Map(), vus = new Map();
let arret = false;
function lancer(nom, definition) {
  console.log('Tempo | début | ' + nom);
  const p = spawn(process.execPath, ['--import','tsx',definition.script], {
    stdio:'inherit', timeout:definition.timeoutMinutes * 60000, killSignal:'SIGKILL'
  });
  actifs.set(nom,p);
  p.on('error', () => console.error('Tempo | lancement impossible | ' + nom));
  p.on('close', code => {
    actifs.delete(nom);
    if (code === 0) console.log('Tempo | succès | ' + nom);
    else console.error('Tempo | échec | ' + nom);
  });
}
function verifier(now) {
  if (arret) return;
  for (const nom of TRACKED_JOBS) {
    const def = JOB_SCHEDULES[nom];
    const quand = +previousOccurrence(parseOnCalendar(def.onCalendar), now);
    if (+now - quand >= 60000 || vus.get(nom) === quand) continue;
    vus.set(nom,quand);
    if (actifs.has(nom)) console.warn('Tempo | déjà en cours | ' + nom);
    else lancer(nom,def);
  }
}
function demarrer(){
  if (process.env.TEMPO_ENV !== 'prod') throw Error('Production requise');
  console.log('Tempo | planificateur | Europe/Paris | ' + TRACKED_JOBS.length + ' tâches');
  verifier(new Date());
  const intervalle = setInterval(() => verifier(new Date()),15000);
  for (const signal of ['SIGINT','SIGTERM']) process.on(signal, () => {
    arret = true;
    clearInterval(intervalle);
    for (const enfant of actifs.values()) enfant.kill('SIGTERM');
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) demarrer();
export { verifier };
