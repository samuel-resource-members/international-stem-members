import inventory from './resource-manifest.json';
import {ZipError, arrayBuffer} from './zip-member';
import {githubReadToken, releaseMember, releaseMemberSize, type ReleaseEnv} from './release-source';
type ResourceEnv=ReleaseEnv;
function memberFailure(error:unknown){
 if(error instanceof ZipError){
  const status=error.code==='NOT_FOUND'?404:error.code==='TOO_LARGE'?413:error.code==='UNSAFE'?400:422;
  return new Response(error.code,{status,headers:{'Cache-Control':'private, no-store'}});
 }
 return new Response('Unavailable',{status:502,headers:{'Cache-Control':'private, no-store'}});
}
export default {
 async fetch(request:Request,env:ResourceEnv){
  const url=new URL(request.url);
  const token=githubReadToken(env);
  const login=url.pathname.match(/^\/github-user\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)$/)?.[1];
  if(login&&request.method==='GET'){
   if(!token)return new Response('Unavailable',{status:503});
   const response=await fetch('https://api.github.com/users/'+login,{headers:{Authorization:`Bearer ${token}`,Accept:'application/vnd.github+json','User-Agent':'stem-member-library','X-GitHub-Api-Version':'2022-11-28'},redirect:'manual'});
   if(response.status===404)return new Response('Not found',{status:404});
   if(!response.ok)return new Response('Unavailable',{status:502});
   const profile=await response.json() as {id:number;login:string};
   return Response.json({id:profile.id,login:profile.login},{headers:{'Cache-Control':'private, no-store'}});
  }
  const memberId=url.pathname.match(/^\/member\/(\d+)$/)?.[1];
  if(memberId&&request.method==='GET'){
   const resource=inventory.find(row=>String(row.id)===memberId);
   const member=url.searchParams.get('path')||'';
   if(!resource||!member)return new Response('Not found',{status:404});
   if(!token)return new Response('Unavailable',{status:503});
   const bytesHeader=request.headers.get('X-Expected-Bytes')||'';
   const shaHeader=request.headers.get('X-Expected-Sha256')||'';
   const expected={bytes:/^\d+$/.test(bytesHeader)?Number(bytesHeader):null,sha256:/^[0-9a-f]{64}$/.test(shaHeader)?shaHeader:null};
   try{
    if(url.searchParams.get('meta')==='1'){
     const bytes=await releaseMemberSize(fetch,env,resource.id,resource.size,member);
     return Response.json({bytes},{headers:{'Cache-Control':'private, no-store'}});
    }
    const extracted=await releaseMember(fetch,env,resource.id,resource.size,member,expected);
    return new Response(arrayBuffer(extracted.data),{headers:{'Content-Type':'application/octet-stream','Content-Length':String(extracted.data.byteLength),'X-Content-SHA256':extracted.sha256,'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'}});
   }catch(error){return memberFailure(error);}
  }
  const id=url.pathname.match(/^\/download\/(\d+)$/)?.[1];
  const resource=inventory.find(row=>String(row.id)===id);
  if(!resource||!['GET','HEAD'].includes(request.method))return new Response('Not found',{status:404});
  const filename=resource.name.replace('_reusable_handoff','').replace('_20261013','');
  const headers=new Headers({'Content-Type':'application/octet-stream','Content-Disposition':`attachment; filename="${filename}"`,'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff','Accept-Ranges':'bytes'});
  if(request.method==='HEAD'){headers.set('Content-Length',String(resource.size));return new Response(null,{headers});}
  if(!token)return new Response('Unavailable',{status:503});
  const range=request.headers.get('Range');if(range&&!/^bytes=(?:\d+-\d*|-\d+)$/.test(range))return new Response('Invalid range',{status:416});
  const upstream:Record<string,string>={Authorization:`Bearer ${token}`,Accept:'application/octet-stream','User-Agent':'stem-member-library','X-GitHub-Api-Version':'2022-11-28'};
  if(range)upstream.Range=range;
  let response=await fetch(`https://api.github.com/repos/samuel-resource-members/international-stem-members/releases/assets/${resource.id}`,{headers:upstream,redirect:'manual'});
  if(response.status===302){
   const target=new URL(response.headers.get('Location')||'');
   if(target.protocol!=='https:'||!['release-assets.githubusercontent.com','objects.githubusercontent.com'].includes(target.hostname))return new Response('Unavailable',{status:502});
   response=await fetch(target,{headers:range?{Range:range}:{},redirect:'manual'});
  }
  if(!response.ok||!response.body)return new Response('Unavailable',{status:response.status===416?416:502});
  for(const key of ['Content-Length','Content-Range','ETag']){const value=response.headers.get(key);if(value)headers.set(key,value);}
  return new Response(response.body,{status:response.status,headers});
 }
};
