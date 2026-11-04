export function isClientDisconnected(req:any,reply:any):boolean{
  const response=reply.raw;
  return response?.writableFinished!==true&&(response?.destroyed===true||response?.socket?.destroyed===true);
}
