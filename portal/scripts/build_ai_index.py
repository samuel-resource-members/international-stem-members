#!/usr/bin/env python3
"""Build the member-only AI catalogue from catalog JSON and the release manifest.

The catalogue lists paths, sizes and SHA-256 values. It does not contain file bytes
or access keys. Deploy copies it into Worker assets; the site does not publish it.
"""
from __future__ import annotations

import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PORTAL = Path(__file__).resolve().parents[1]
HASH = __import__('re').compile(r'^[0-9a-f]{64}$')
IDENT = __import__('re').compile(r'^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$')


def year_text(value):
    if isinstance(value, int) and 1000 <= value <= 9999:
        return str(value)
    if isinstance(value, str) and value.isdigit() and len(value) == 4:
        return value
    return ''


def assemble(root: Path, manifest):
    assets = []
    by_name = {}
    for row in manifest:
        name = row['name']
        if name in by_name or not HASH.fullmatch(row.get('sha256', '')) or not isinstance(row.get('id'), int):
            raise SystemExit(f'资料包索引无效：{name}')
        asset = {'name': name, 'id': row['id'], 'bytes': row['size'], 'sha256': row['sha256'], 'release': row['tag']}
        assets.append(asset)
        by_name[name] = asset
    index = json.loads((root / 'catalog/index.json').read_text(encoding='utf-8'))
    courses = []
    for course in index['courses']:
        course_id = course['course_id']
        detail = json.loads((root / 'catalog/courses' / f'{course_id}.json').read_text(encoding='utf-8'))
        years = []
        for year in detail.get('years', []):
            text = year_text(year)
            if text and text not in years:
                years.append(text)
        courses.append({'id': course_id, 'subject': course.get('subject') or detail.get('subject') or '', 'years': years, 'questions': course.get('question_count') or 0})
    papers = []
    files = []
    skipped = 0
    for path in sorted((root / 'catalog/papers').glob('*.json')):
        paper = json.loads(path.read_text(encoding='utf-8'))
        paper_id = paper.get('group') or path.stem
        course_id = paper.get('course_id') or ''
        if not IDENT.fullmatch(str(paper_id)) or not IDENT.fullmatch(str(course_id)):
            skipped += len(paper.get('questions', []))
            continue
        label = paper.get('group') or paper_id
        questions = paper.get('questions') or []
        years = sorted({year_text(item.get('year')) for item in questions if year_text(item.get('year'))})
        papers.append({'id': paper_id, 'courseId': course_id, 'year': years[0] if len(years) == 1 else '', 'label': str(label)[:200], 'questions': len(questions)})
        for question in questions:
            question_id = question.get('id')
            if not isinstance(question_id, str) or not question_id:
                skipped += 1
                continue
            year = year_text(question.get('year'))
            for item in question.get('files') or []:
                record = file_record(item, course_id, year, paper_id, question_id, by_name)
                if record:
                    files.append(record)
                else:
                    skipped += 1
    return {'schema': 1, 'repository': 'samuel-resource-members/international-stem-members', 'assets': assets, 'courses': courses, 'papers': papers, 'files': files}, skipped


def main():
    manifest = json.loads((PORTAL / 'src/resource-manifest.json').read_text(encoding='utf-8'))
    payload, skipped = assemble(ROOT, manifest)
    encoded = json.dumps(payload, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    if len(encoded) >= 20 * 1024 * 1024:
        raise SystemExit('AI 目录超过 Worker 静态资源单文件上限。')
    destination = PORTAL / 'dist/ai-index.json'
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_bytes(encoded)
    print(json.dumps({'courses': len(payload['courses']), 'papers': len(payload['papers']), 'files': len(payload['files']), 'skipped': skipped, 'bytes': len(encoded)}, ensure_ascii=False))


def file_record(item, course_id, year, paper_id, question_id, assets):
    if not isinstance(item, dict):
        return None
    member = item.get('member') if isinstance(item.get('member'), str) and item.get('member') else None
    path = item.get('path') if isinstance(item.get('path'), str) and item.get('path') else member
    asset_name = item.get('shard') or item.get('package')
    if not isinstance(asset_name, str) or asset_name not in assets:
        return None
    kind = 'member' if member or item.get('shard') else 'package'
    if kind == 'package':
        member = None
        path = path or asset_name
    if not path:
        return None
    sha = item.get('sha256')
    size = item.get('bytes')
    if sha is not None and not (isinstance(sha, str) and HASH.fullmatch(sha)):
        return None
    if size is not None and not (isinstance(size, int) and size >= 0):
        return None
    if kind == 'member' and not member:
        member = path
    return {'courseId': course_id, 'year': year, 'paperId': paper_id, 'questionId': question_id, 'path': path, 'bytes': size, 'sha256': sha, 'asset': asset_name, 'member': member, 'kind': kind}


if __name__ == '__main__':
    main()
