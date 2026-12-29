export interface Delivery {
  version:string;
  repo:string;
  head:string;
  branch:string;
  pushed:string;
  base:string;
  baseHead:string;
  dirty:boolean;
  matchesHead:boolean;
  verified:boolean;
  pr:{number:number; title:string; url:string; draft:boolean;
    mergeability?:'mergeable'|'conflict'|'checking'|'draft'|'behind'|'blocked'|'unknown'}|null;
  ci:{state:string; complete:boolean; details:{name:string;state:string;summary:string;source?:string;runId?:number}[]};
  annotations?: {check:string; path:string; line:number|null; message:string}[];
  annotationsPartial?: boolean;
  commentsPartial?: boolean;
  reviews?: {partial:boolean; decisions:{author:string;state:'approved'|'changes_requested';text:string}[]};
  comments:{path:string;line:number|null;text:string;current:boolean}[];
}
