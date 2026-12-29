import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("Matrix adapter permits one matching POST even on failure, without cache, retries or rebootstrap", () => {
  const result = spawnSync(
    "python3",
    [
      "-I",
      "-B",
      "-c",
      `
import asyncio,runpy
from types import SimpleNamespace
from unittest.mock import Mock

guard = runpy.run_path("dashboard/matrix_once.py")
install = guard["install_guard"]
response=SimpleNamespace(status_code=429,headers={"Retry-After":"5400","other":"private"})
guard["report_hold"](SimpleNamespace(response=response))
async def check(command,name,adults):
    sent=[]
    class Fake:
        def __init__(self,**kw):
            assert kw==dict(cache_read=False,cache_write=False,rebootstrap=False,impersonate=None)
        async def _post_once(self,url,body,*,cache):
            assert not cache
            sent.append(body)
            raise TimeoutError()
    client=SimpleNamespace(MatrixClient=Fake,_CALENDAR_BROWNOUT_RETRIES=2,SEARCH_URL="local")
    stamina=Mock()
    install(client,stamina,command,adults)
    stamina.set_active.assert_called_once_with(False)
    assert client._CALENDAR_BROWNOUT_RETRIES==0
    inputs={"pax":{"adults":adults},"cabin":"COACH","currency":"USD"}
    body={"name":name,"inputs":inputs}
    for wrong in [dict(body,name="other"),dict(body,inputs=dict(inputs,pax={"adults":10}))]:
        try: await Fake()._post_once("local",wrong,cache=True)
        except RuntimeError: pass
        else: raise AssertionError()
    try: await Fake()._post_once("local",body,cache=True)
    except TimeoutError: pass
    try: await Fake()._post_once("local",body,cache=True)
    except RuntimeError: pass
    else: raise AssertionError()
    assert sent==[body]

asyncio.run(check("calendar","calendar",1))
asyncio.run(check("search","specificDatesSlice",3))
`,
    ],
    { encoding: "utf8", timeout: 5000 },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "429\nRetry-After: 5400\n");
});
