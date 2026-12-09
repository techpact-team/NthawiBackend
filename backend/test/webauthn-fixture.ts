import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { isoBase64URL, isoCBOR } from '@simplewebauthn/server/helpers'
import type { AssertionInput, RegistrationInput } from '../src/modules/attendance/personal-credential.dto'

const toBase64Url=(bytes:Uint8Array)=>isoBase64URL.fromBuffer(Buffer.from(bytes))
export type SyntheticAuthenticator={privateKey:ReturnType<typeof generateKeyPairSync>['privateKey'];credentialId:string;counter:number;backupEligible:boolean}

function clientData(type:'webauthn.create'|'webauthn.get',challenge:string,origin:string) {
  return toBase64Url(Buffer.from(JSON.stringify({type,challenge,origin,crossOrigin:false})))
}
export function registration(challenge:string,origin:string,rpId:string,backupEligible=false) {
  const pair=generateKeyPairSync('ec',{namedCurve:'prime256v1'})
  const jwk=pair.publicKey.export({format:'jwk'}) as {x:string;y:string}
  const cose=new Map<number|string,unknown>([[1,2],[3,-7],[-1,1],[-2,isoBase64URL.toBuffer(jwk.x)],[-3,isoBase64URL.toBuffer(jwk.y)]])
  const publicKey=Buffer.from(isoCBOR.encode(cose as Parameters<typeof isoCBOR.encode>[0]))
  const credentialId=toBase64Url(Buffer.from(`fixture-key-${Date.now()}-${Math.random()}`))
  const idBytes=isoBase64URL.toBuffer(credentialId)
  const flags=0x01|0x04|0x40|(backupEligible?0x08|0x10:0)
  const authData=Buffer.concat([
    createHash('sha256').update(rpId).digest(),Buffer.from([flags,0,0,0,0]),Buffer.alloc(16),
    Buffer.from([idBytes.length>>8,idBytes.length&255]),Buffer.from(idBytes),
    publicKey,
  ])
  const attestationObject=toBase64Url(Buffer.from(isoCBOR.encode(new Map<string,unknown>([
    ['fmt','none'],['attStmt',new Map()],['authData',authData],
  ]) as Parameters<typeof isoCBOR.encode>[0])))
  const input:RegistrationInput={id:credentialId,clientDataJSON:clientData('webauthn.create',challenge,origin),attestationObject}
  return {input,publicKey,authenticator:{privateKey:pair.privateKey,credentialId,counter:0,backupEligible} as SyntheticAuthenticator}
}
export function assertion(authenticator:SyntheticAuthenticator,challenge:string,origin:string,rpId:string,counter=authenticator.counter+1,userHandle?:string,userVerified=true) {
  const authData=Buffer.concat([
    createHash('sha256').update(rpId).digest(),
    Buffer.from([0x01|(userVerified?4:0)|(authenticator.backupEligible?0x08|0x10:0),(counter>>>24)&255,(counter>>>16)&255,(counter>>>8)&255,counter&255]),
  ])
  const clientDataJSON=clientData('webauthn.get',challenge,origin)
  const hash=createHash('sha256').update(isoBase64URL.toBuffer(clientDataJSON)).digest()
  const signature=sign('sha256',Buffer.concat([authData,hash]),authenticator.privateKey)
  const input:AssertionInput={id:authenticator.credentialId,clientDataJSON,authenticatorData:toBase64Url(authData),signature:toBase64Url(signature)}
  if(userHandle!==undefined) input.userHandle=userHandle
  authenticator.counter=counter
  return input
}
