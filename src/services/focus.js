/**
 * Planificateur de session Focus (Pomodoro complet : Travail + Pauses + Fin -> Libre)
 * adapté dynamiquement à l'âge, au niveau scolaire et aux objectifs de l'enfant.
 */

export function parseAgeYears(memory = {}) {
  const ageText = String(memory.age || '');
  const match = ageText.match(/(\d{1,2})/);
  if (match) {
    const n = Number.parseInt(match[1], 10);
    if (n >= 3 && n <= 99) return n;
  }

  // Fallback sur la classe scolaire si mentionnée dans la situation/résumé/notes
  const combined = [
    memory.situation_familiale || '',
    memory.resume_global || '',
    ...(Array.isArray(memory.notes) ? memory.notes : [])
  ].join(' ');

  if (/\b(maternelle|petite section|moyenne section|grande section)\b/i.test(combined)) return 5;
  if (/\b(cp|ce1|ce2|cm1|cm2|primaire)\b/i.test(combined)) return 9;
  if (/\b(6e|6ème|5e|5ème|4e|4ème|3e|3ème|coll[èe]ge|brevet)\b/i.test(combined)) return 13;
  if (/\b(seconde|2nde|premi[èe]re|1[èe]re|terminale|lyc[ée]e|bac)\b/i.test(combined)) return 16;
  if (/\b(fac|universit[ée]|[ée]tudiant|master|licence|pr[ée]pa|concours)\b/i.test(combined)) return 20;

  return null;
}

/**
 * Calcule un plan Focus (durée travail, durée pause, nombre de cycles) cohérent avec le profil.
 *
 * @param {object} memory Profil mémoire de l'enfant actif
 * @returns {{ workMinutes: number, breakMinutes: number, totalCycles: number, profileTag: string, summary: string }}
 */
export function computeFocusPlan(memory = {}) {
  const age = parseAgeYears(memory);
  const goalsText = [
    ...(Array.isArray(memory.objectifs_souhaits) ? memory.objectifs_souhaits : []),
    ...(Array.isArray(memory.besoins_emotionnels) ? memory.besoins_emotionnels : []),
    memory.resume_global || ''
  ].join(' ');

  let workMinutes = 25;
  let breakMinutes = 5;
  let totalCycles = 2;
  let profileTag = 'Standard';

  if (age !== null) {
    if (age <= 6) {
      workMinutes = 10;
      breakMinutes = 3;
      totalCycles = 2;
      profileTag = `Maternelle (~${age} ans)`;
    } else if (age <= 10) {
      workMinutes = 15;
      breakMinutes = 3;
      totalCycles = 2;
      profileTag = `Primaire (~${age} ans)`;
    } else if (age <= 13) {
      workMinutes = 20;
      breakMinutes = 4;
      totalCycles = 2;
      profileTag = `Collège (~${age} ans)`;
    } else if (age <= 18) {
      workMinutes = 25;
      breakMinutes = 5;
      totalCycles = 2;
      profileTag = `Adolescent (${age} ans)`;
    } else {
      workMinutes = 30;
      breakMinutes = 5;
      totalCycles = 2;
      profileTag = `Adulte (${age} ans)`;
    }
  }

  // Ajustements fins selon les objectifs ou besoins émotionnels détectés
  if (/\b(concentration difficile|tdah|fatigue|stress|doucement|courte r[ée]vision|rapide)\b/i.test(goalsText)) {
    workMinutes = Math.max(10, workMinutes - 5);
    breakMinutes = Math.max(3, breakMinutes);
    profileTag += ' • Doux';
  } else if (/\b(examen|concours|bac|brevet|partiel|intensif)\b/i.test(goalsText)) {
    totalCycles = Math.max(totalCycles, 2);
    if (workMinutes < 25 && (age === null || age >= 12)) {
      workMinutes = 25;
      breakMinutes = 5;
    }
    profileTag += ' • Objectif examen';
  }

  return {
    workMinutes,
    breakMinutes,
    totalCycles,
    profileTag,
    summary: `${workMinutes}m travail / ${breakMinutes}m pause × ${totalCycles} (${profileTag})`
  };
}
