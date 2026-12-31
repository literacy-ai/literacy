// API-only checks against fresh, disposable databases. No browser installation needed.
import { test, expect } from "@playwright/test";
import { BASE, call, ok, signIn, startFresh, attachServerOutputOnFailure, type Who } from "./fresh";

attachServerOutputOnFailure();

async function attach(who: Who, page: string) {
  const form = new FormData();
  form.append("file", new Blob(["notes"], {type:"text/plain"}), "notes.txt");
  const uploaded = await fetch(BASE + "/api/uploads?pageId=" + page, {
    method: "POST", headers: {cookie: who.cookie}, body: form,
  });
  expect(uploaded.status).toBe(200);
  return (await uploaded.json()).url as string;
}

test("owner, member and guest file access follows page sharing and revocation @smoke", async () => {
  const app = await startFresh();
  try {
    const owner = await signIn({name:"Owner"});
    expect((await ok(owner,"GET","/api/bootstrap")).role).toBe("owner");
    const member = await signIn({name:"Member"});
    const page = await ok(owner,"POST","/api/pages",{title:"Private",isPrivate:true});
    const file = await attach(owner,page.id);
    expect((await call(owner,"GET",file)).text).toBe("notes");
    expect((await call(member,"GET",file)).status).toBe(404);
    const token = (await ok(member,"POST","/api/tokens",{name:"fixture"})).token;
    const viaToken = () => call(null,"GET", file, undefined,{authorization:"Bearer "+token});
    expect((await viaToken()).status).toBe(404);
    const share = "/api/pages/"+page.id+"/sharing/";
    const email = "guest@example.test";
    await ok(owner,"POST",share+"invite",{people:[{email},{userId:member.user.id}],level:"view"});
    const guest = await signIn({email});
    expect((await ok(guest,"GET","/api/bootstrap")).role).toBe("guest");
    expect((await call(guest,"GET",file)).text).toBe("notes");
    expect((await viaToken()).text).toBe("notes");
    for (const who of [member, guest]) {
      await ok(owner,"PATCH",share+"people",{type:"user",id:who.user.id,level:"none"});
      expect((await call(who,"GET",file)).status).toBe(404);
      expect((await call(who,"HEAD",file)).status).toBe(404);
    }
    expect((await viaToken()).status).toBe(404);
    await ok(owner,"DELETE","/api/workspaces/default/members/"+member.user.id);
    expect((await viaToken()).status).toBe(401);
    expect((await call(member,"GET","/api/bootstrap",undefined,{"x-workspace":"default"})).status).toBe(403);
  } finally {
    await app.stop();
  }
});
