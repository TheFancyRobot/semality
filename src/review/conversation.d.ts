export function messageSections(text:string): {quoted:boolean; text:string}[];
export function conversationKey(ref:{accountId:string; threadId?:string; messageId:string}):string;
