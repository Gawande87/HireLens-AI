'use strict';

/**
 * Deterministic, explainable inputs for automated screening.
 *
 * Design rules (they follow the rest of HireLens):
 *  - Only job-relevant evidence is used: skills, work/project evidence.
 *  - Nothing here looks at name, education institute/year, location, or any
 *    other field that could act as a proxy for a protected characteristic.
 *  - The resume authenticity heuristic is NOT used (the AI service documents
 *    it as a signal, never a hiring verdict). GitHub is NOT used (weight 0).
 *
 * Every function returns a number in [0, 100] (or null when it cannot be
 * computed) so the AI service's /score/candidate can validate it.
 */

// Tunable: how much a *non-exact* semantic skill match is trusted.
const SEMANTIC_MIN = 75; // similarity below this earns no credit
const SEMANTIC_CAP = 85; // near-synonyms never count as a full match
const NICE_TO_HAVE_WEIGHT = 0.3; // optional skills contribute 30% when present

const ALIASES = new Map(Object.entries({
  js: 'javascript',
  ts: 'typescript',
  py: 'python',
  golang: 'go',
  k8s: 'kubernetes',
  postgres: 'postgresql',
  mongo: 'mongodb',
  node: 'node.js',
  nodejs: 'node.js',
  reactjs: 'react',
  'react.js': 'react',
  vuejs: 'vue',
  'vue.js': 'vue',
  expressjs: 'express',
  'express.js': 'express',
  'next.js': 'nextjs',
  'c sharp': 'c#',
  dotnet: '.net',
}));

const GENERIC_TITLE_WORDS = new Set([
  'senior', 'junior', 'lead', 'staff', 'principal', 'intern', 'associate',
  'engineer', 'developer', 'programmer', 'specialist', 'manager', 'analyst',
  'the', 'and', 'for', 'with', 'of', 'to', 'in',
]);

const round2 = (n) => Math.round(n * 100) / 100;
const clamp100 = (n) => Math.max(0, Math.min(100, n));
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function canonicalSkill(value) {
  let s = String(value ?? '').toLowerCase().normalize('NFKC');
  s = s.replace(/[^a-z0-9+#.\s/-]/g, ' ').replace(/\s+/g, ' ').trim();
  s = s.replace(/\.+$/, '');
  return ALIASES.get(s) || s;
}

function uniqueSkills(list, limit = 100) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    if (typeof raw !== 'string') continue;
    const display = raw.trim();
    const key = canonicalSkill(display);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(display);
    if (out.length >= limit) break;
  }
  return out;
}

function variantsOf(canon) {
  const out = new Set([canon]);
  for (const [alias, target] of ALIASES) if (target === canon) out.add(alias);
  return [...out];
}

function textHasSkill(textLower, skill) {
  const canon = canonicalSkill(skill);
  if (!canon) return false;
  return variantsOf(canon).some((variant) =>
    new RegExp(`(?<![a-z0-9+#])${escapeRegExp(variant)}(?![a-z0-9+#])`).test(textLower));
}

/**
 * Coverage of the job's required skills by the candidate's resume skills.
 * Exact (alias-aware) match = full credit. Otherwise a strong semantic match
 * from the AI service earns partial credit. Returns null if the job has no
 * required skills (nothing to measure).
 */
function computeSkillMatch(requiredSkills, candidateSkills, semantic = null, niceToHaveSkills = []) {
  const required = uniqueSkills(requiredSkills);
  if (required.length === 0) return null;

  const have = new Set(uniqueSkills(candidateSkills, 500).map(canonicalSkill));
  const similarityBySkill = new Map();
  for (const m of semantic?.matches || []) {
    similarityBySkill.set(canonicalSkill(m?.resumeSkill), Number(m?.similarity) || 0);
  }

  const grade = (skill) => {
    const key = canonicalSkill(skill);
    const exact = have.has(key);
    const similarity = similarityBySkill.get(key) || 0;
    const credit = exact ? 100 : similarity >= SEMANTIC_MIN ? Math.min(SEMANTIC_CAP, similarity) : 0;
    return { skill, via: exact ? 'exact' : credit > 0 ? 'semantic' : 'none', exact, similarity, credit };
  };
  const average = (detail) => detail.length
    ? detail.reduce((sum, item) => sum + item.credit, 0) / detail.length
    : 0;
  const summarise = (detail) => ({
    matched: detail.filter((d) => d.exact).map((d) => d.skill),
    partial: detail.filter((d) => d.via === 'semantic').map((d) => ({
      skill: d.skill, via: d.via, credit: d.credit,
    })),
    missing: detail.filter((d) => !d.exact).map((d) => d.skill),
  });

  const mustDetail = required.map(grade);
  const mustScore = average(mustDetail);
  const mustKeys = new Set(required.map(canonicalSkill));
  const nice = uniqueSkills(niceToHaveSkills)
    .filter((skill) => !mustKeys.has(canonicalSkill(skill)));
  const niceDetail = nice.map(grade);
  const score = nice.length
    ? mustScore * (1 - NICE_TO_HAVE_WEIGHT) + average(niceDetail) * NICE_TO_HAVE_WEIGHT
    : mustScore;

  return {
    score: round2(clamp100(score)),
    mustHaveScore: round2(clamp100(mustScore)),
    ...summarise(mustDetail),
    niceToHave: nice.length ? { total: nice.length, ...summarise(niceDetail) } : null,
    usedSemantic: Boolean(semantic),
  };
}

function dropOverlappingSkills(required, niceToHave) {
  const taken = new Set((required || []).map(canonicalSkill));
  return (niceToHave || []).filter((skill) => !taken.has(canonicalSkill(skill)));
}

/**
 * Structural completeness of the parsed resume (v1). Skills and
 * work-or-project evidence count equally, so a strong early-career resume
 * built on projects is not penalised for having no job history.
 */
function computeResumeQuality(resume) {
  const skills = uniqueSkills(resume?.skills, 500).length;
  const experience = (resume?.experience || []).filter((e) => e?.role && e?.company).length;
  const projects = (resume?.projects || []).filter((p) => p?.title && (p?.description || p?.techStack?.length)).length;
  const skillPoints = (Math.min(skills, 8) / 8) * 50;
  const evidencePoints = (Math.min(experience + projects, 4) / 4) * 50;
  return round2(clamp100(skillPoints + evidencePoints));
}

/**
 * Evidence that the candidate has *used* the required skills in work or
 * projects (not just listed them), plus overlap between the job title and
 * past roles/projects.
 */
function computeExperienceRelevance(resume, job) {
  const required = uniqueSkills(job?.requiredSkills);
  const roles = (resume?.experience || []).map((e) => `${e?.role || ''}`);
  const projectTitles = (resume?.projects || []).map((p) => `${p?.title || ''}`);
  const corpus = [
    ...(resume?.experience || []).map((e) => `${e?.role || ''} ${e?.company || ''}`),
    ...(resume?.projects || []).map((p) => `${p?.title || ''} ${p?.description || ''} ${(p?.techStack || []).join(' ')}`),
  ].join('\n').toLowerCase();

  const evidenced = required.filter((skill) => textHasSkill(corpus, skill));
  const evidence = required.length ? evidenced.length / required.length : 0;

  const titleTokens = String(job?.title || '').toLowerCase().split(/[^a-z0-9+#.]+/)
    .filter((t) => t.length > 2 && !GENERIC_TITLE_WORDS.has(t));
  const history = [...roles, ...projectTitles].join(' ').toLowerCase();
  const overlap = titleTokens.length
    ? titleTokens.filter((t) => history.includes(t)).length / titleTokens.length
    : null;

  const score = overlap === null ? evidence * 100 : evidence * 75 + overlap * 25;
  return { score: round2(clamp100(score)), evidencedSkills: evidenced };
}

module.exports = {
  canonicalSkill,
  uniqueSkills,
  computeSkillMatch,
  computeResumeQuality,
  computeExperienceRelevance,
  SEMANTIC_MIN,
  SEMANTIC_CAP,
  NICE_TO_HAVE_WEIGHT,
  dropOverlappingSkills,
};
