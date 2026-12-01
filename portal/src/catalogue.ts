export type LibraryAsset = {name: string; id: number; bytes: number; sha256: string; release: string};
export type LibraryFile = {
  courseId: string;
  year: string;
  paperId: string;
  questionId: string;
  path: string;
  bytes: number | null;
  sha256: string | null;
  asset: string;
  member: string | null;
  kind: 'member' | 'package';
};
export type LibraryPaper = {id: string; courseId: string; year: string; label: string; questions: number};
export type LibraryCourse = {id: string; subject: string; years: string[]; questions: number};
export type Catalogue = {assets: LibraryAsset[]; courses: LibraryCourse[]; papers: LibraryPaper[]; files: LibraryFile[]};
export type Selection = {courses: string[]; years: string[]; papers: string[]; questions: string[]; paths: string[]; names: string[]};

const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;

function text(value: unknown, max = 500): string | null {
  return typeof value === 'string' && value.length <= max ? value : null;
}

function fileRecord(value: unknown, assets: Map<string, LibraryAsset>): LibraryFile | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  const courseId = text(row.courseId, 80);
  const year = text(row.year, 16);
  const paperId = text(row.paperId, 160);
  const questionId = text(row.questionId, 200);
  const path = text(row.path);
  const asset = text(row.asset, 200);
  const member = row.member == null ? null : text(row.member);
  const kind = row.kind === 'member' || row.kind === 'package' ? row.kind : null;
  const bytes = row.bytes == null ? null : row.bytes;
  const sha256 = row.sha256 == null ? null : row.sha256;
  if (!courseId || year == null || !paperId || !questionId || !path || !asset || !kind) return null;
  if (!ID.test(courseId) || (year !== '' && !/^\d{4}$/.test(year)) || !ID.test(paperId)) return null;
  if (member !== null && (!member || member.length > 500)) return null;
  if (bytes !== null && (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0)) return null;
  if (sha256 !== null && (typeof sha256 !== 'string' || !HASH.test(sha256))) return null;
  if (!assets.has(asset)) return null;
  return {courseId, year, paperId, questionId, path, bytes, sha256, asset, member, kind};
}

export function parseCatalogue(value: unknown): Catalogue {
  if (!value || typeof value !== 'object') throw new Error('CATALOGUE_UNAVAILABLE');
  const body = value as Record<string, unknown>;
  if (body.schema !== 1 || !Array.isArray(body.assets) || !Array.isArray(body.courses) || !Array.isArray(body.papers) || !Array.isArray(body.files)) throw new Error('CATALOGUE_UNAVAILABLE');
  const assets: LibraryAsset[] = [];
  const byName = new Map<string, LibraryAsset>();
  for (const item of body.assets) {
    if (!item || typeof item !== 'object') throw new Error('CATALOGUE_UNAVAILABLE');
    const row = item as Record<string, unknown>;
    const name = text(row.name, 200);
    const release = text(row.release, 80);
    if (!name || !release || typeof row.id !== 'number' || !Number.isSafeInteger(row.id) || row.id <= 0) throw new Error('CATALOGUE_UNAVAILABLE');
    if (typeof row.bytes !== 'number' || !Number.isSafeInteger(row.bytes) || row.bytes < 0 || typeof row.sha256 !== 'string' || !HASH.test(row.sha256)) throw new Error('CATALOGUE_UNAVAILABLE');
    if (byName.has(name)) throw new Error('CATALOGUE_UNAVAILABLE');
    const asset = {name, id: row.id, bytes: row.bytes, sha256: row.sha256, release};
    assets.push(asset);
    byName.set(name, asset);
  }
  const courses: LibraryCourse[] = body.courses.map(item => {
    if (!item || typeof item !== 'object') throw new Error('CATALOGUE_UNAVAILABLE');
    const row = item as Record<string, unknown>;
    const id = text(row.id, 80);
    const subject = text(row.subject, 40);
    if (!id || !ID.test(id) || !subject || !Array.isArray(row.years) || typeof row.questions !== 'number') throw new Error('CATALOGUE_UNAVAILABLE');
    return {id, subject, years: row.years.map(year => String(year)), questions: row.questions};
  });
  const papers: LibraryPaper[] = body.papers.map(item => {
    if (!item || typeof item !== 'object') throw new Error('CATALOGUE_UNAVAILABLE');
    const row = item as Record<string, unknown>;
    const id = text(row.id, 160);
    const courseId = text(row.courseId, 80);
    const year = text(row.year, 16) ?? '';
    const label = text(row.label, 200) ?? id;
    if (!id || !courseId || typeof row.questions !== 'number' || !label) throw new Error('CATALOGUE_UNAVAILABLE');
    return {id, courseId, year, label, questions: row.questions};
  });
  const files = body.files.map(item => fileRecord(item, byName));
  if (files.some(file => file === null)) throw new Error('CATALOGUE_UNAVAILABLE');
  return {assets, courses, papers, files: files as LibraryFile[]};
}

let cached: Promise<Catalogue> | null = null;

export function loadCatalogue(assets: Fetcher): Promise<Catalogue> {
  if (!cached) {
    cached = assets.fetch(new Request('https://assets.local/ai-index.json')).then(async response => {
      if (!response.ok) throw new Error('CATALOGUE_UNAVAILABLE');
      return parseCatalogue(await response.json());
    }).catch(error => {
      cached = null;
      throw error;
    });
  }
  return cached;
}

export function clearCatalogueCache() {
  cached = null;
}

function same(value: string, expected: string): boolean {
  return value.localeCompare(expected, undefined, {sensitivity: 'accent'}) === 0;
}

export function selectFiles(catalogue: Catalogue, selection: Selection): LibraryFile[] {
  const courses = new Set(selection.courses.map(course => course.toLowerCase()));
  const years = new Set(selection.years);
  const papers = new Set(selection.papers.map(paper => paper.toLowerCase()));
  const questions = new Set(selection.questions);
  const paths = new Set(selection.paths);
  const names = selection.names.map(name => name.toLowerCase());
  return catalogue.files.filter(file => {
    if (courses.size && !courses.has(file.courseId.toLowerCase())) return false;
    if (years.size && !years.has(file.year)) return false;
    if (papers.size && !papers.has(file.paperId.toLowerCase())) return false;
    if (questions.size && !questions.has(file.questionId)) return false;
    if (paths.size && !paths.has(file.path) && !(file.member && paths.has(file.member))) return false;
    if (names.length && !names.some(name => file.asset.toLowerCase().includes(name))) return false;
    return true;
  });
}

export function hasSelection(selection: Selection): boolean {
  return Boolean(selection.courses.length || selection.years.length || selection.papers.length || selection.questions.length || selection.paths.length || selection.names.length);
}

export function publicFile(catalogue: Catalogue, file: LibraryFile) {
  const asset = catalogue.assets.find(item => item.name === file.asset);
  return {
    courseId: file.courseId,
    year: file.year,
    paperId: file.paperId,
    questionId: file.questionId,
    path: file.path,
    member: file.member,
    kind: file.kind,
    bytes: file.kind === 'package' ? asset?.bytes ?? file.bytes : file.bytes,
    sha256: file.kind === 'package' ? asset?.sha256 ?? file.sha256 : file.sha256,
    asset: file.asset,
    assetBytes: asset?.bytes ?? null,
    assetSha256: asset?.sha256 ?? null,
    release: asset?.release ?? null,
  };
}

export function courseView(catalogue: Catalogue) {
  return catalogue.courses.map(course => {
    const files = catalogue.files.filter(file => same(file.courseId, course.id));
    const years = [...new Set(files.map(file => file.year).filter(Boolean))].sort();
    return {
      courseId: course.id,
      subject: course.subject,
      years: years.length ? years : course.years,
      questionCount: course.questions,
      paperCount: catalogue.papers.filter(paper => same(paper.courseId, course.id)).length,
      fileCount: files.length,
      knownBytes: files.reduce((sum, file) => sum + (file.bytes ?? 0), 0),
    };
  });
}

export function paperView(catalogue: Catalogue, courseId: string, year?: string) {
  const papers = catalogue.papers.filter(paper => same(paper.courseId, courseId) && (!year || paper.year === year));
  return papers.map(paper => {
    const files = catalogue.files.filter(file => same(file.courseId, courseId) && file.paperId === paper.id && (!year || file.year === year));
    return {...paper, fileCount: files.length, knownBytes: files.reduce((sum, file) => sum + (file.bytes ?? 0), 0)};
  });
}
