import {ZipError, extractMember, describeMember, type ByteRange} from './zip-member.ts';

const RELEASE_HOSTS = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
export const MEMBER_REPOSITORY_API = 'https://api.github.com/repos/samuel-resource-members/international-stem-members';

export type ReleaseEnv = {
  GITHUB_READ_TOKEN?: string;
  RESOURCE_GITHUB_TOKEN?: string;
  RESOURCE_UPSTREAM?: string;
};

export function githubReadToken(env: ReleaseEnv): string {
  return env.GITHUB_READ_TOKEN || env.RESOURCE_GITHUB_TOKEN || '';
}

export function loopbackUpstream(value: string | undefined): string | null {
  return value && /^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/.test(value) ? value : null;
}

function assetUrl(assetId: number, upstream: string | null): string {
  const origin = upstream || 'https://api.github.com';
  return `${origin}/repos/samuel-resource-members/international-stem-members/releases/assets/${assetId}`;
}

async function readRange(fetchImpl: typeof fetch, token: string, url: string, start: number, end: number, allowRedirect: boolean): Promise<Uint8Array> {
  const range = `bytes=${start}-${end - 1}`;
  const response = await fetchImpl(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/octet-stream',
      'User-Agent': 'stem-member-library',
      'X-GitHub-Api-Version': '2022-11-28',
      Range: range,
    },
    redirect: 'manual',
  });
  if (response.status === 301 || response.status === 302) {
    const target = new URL(response.headers.get('Location') || 'http://invalid');
    if (!allowRedirect || target.protocol !== 'https:' || !RELEASE_HOSTS.has(target.hostname)) throw new ZipError('INVALID');
    const redirected = await fetchImpl(target, {headers: {Range: range, 'User-Agent': 'stem-member-library'}, redirect: 'manual'});
    if (redirected.status !== 206) throw new ZipError('INVALID');
    return new Uint8Array(await redirected.arrayBuffer());
  }
  if (response.status !== 206) throw new ZipError('INVALID');
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength !== end - start) throw new ZipError('INVALID');
  return bytes;
}

export function releaseRange(fetchImpl: typeof fetch, token: string, assetId: number, upstream: string | null): ByteRange {
  const url = assetUrl(assetId, upstream);
  return (start, end) => readRange(fetchImpl, token, url, start, end, upstream === null);
}

export async function releaseMember(fetchImpl: typeof fetch, env: ReleaseEnv, assetId: number, assetSize: number, member: string, expected?: {bytes?: number | null; sha256?: string | null}) {
  const token = githubReadToken(env);
  if (!token || !Number.isSafeInteger(assetId) || assetId <= 0) throw new ZipError('INVALID');
  const read = releaseRange(fetchImpl, token, assetId, loopbackUpstream(env.RESOURCE_UPSTREAM));
  return extractMember(assetSize, read, member, expected);
}

export async function releaseMemberSize(fetchImpl: typeof fetch, env: ReleaseEnv, assetId: number, assetSize: number, member: string): Promise<number> {
  const token = githubReadToken(env);
  if (!token) throw new ZipError('INVALID');
  const entry = await describeMember(assetSize, releaseRange(fetchImpl, token, assetId, loopbackUpstream(env.RESOURCE_UPSTREAM)), member);
  return entry.uncompressedSize;
}
