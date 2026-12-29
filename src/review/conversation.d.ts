export function messageSections(text:string): {quoted:boolean; text:string}[] | null;
export function conversationKey(ref:{accountId:string; threadId?:string; messageId:string}):string;
export function activeRequest(kind: string): boolean;
