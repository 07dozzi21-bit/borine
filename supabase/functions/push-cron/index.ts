// 보리네 알림 발송: 5분마다 예약 실행(새 과제 · 마감 알림 · 수업 알림) + 학생의 "테스트 알림"
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
};
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const W = "일월화수목금토";
const mdw = (s: string) => { const d = new Date(s + "T00:00:00Z"); return `${d.getUTCMonth() + 1}/${d.getUTCDate()}(${W[d.getUTCDay()]})`; };
const hm12 = (t: string) => { const [h, m] = t.split(":").map(Number); return `${h < 12 ? "오전" : "오후"} ${h % 12 || 12}:${pad(m)}`; };
const DEF = { new_hw: true, due_on: true, due_when: "prev", due_hour: 20, lesson_on: true, lesson_min: 60, lesson_opts: ["60"] as string[] };

type Msg = { uid: string; key: string; title: string; body: string; tag: string };

let vapidReady = false;
async function secrets() {
  const { data } = await sb.from("app_secrets").select("key,value").in("key", ["vapid_public", "vapid_private", "cron_secret"]);
  const S: Record<string, string> = {};
  (data || []).forEach((r: { key: string; value: string }) => (S[r.key] = r.value));
  if (!vapidReady) { webpush.setVapidDetails("https://07dozzi21-bit.github.io/borine/", S.vapid_public, S.vapid_private); vapidReady = true; }
  return S;
}

async function sendTo(uid: string, m: { title: string; body: string; tag: string }) {
  const { data: subs } = await sb.from("push_subs").select("*").eq("user_id", uid);
  let ok = 0;
  for (const s of subs || []) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        JSON.stringify({ title: m.title, body: m.body, tag: m.tag, url: "./" }), { TTL: 3600 });
      ok++;
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) await sb.from("push_subs").delete().eq("endpoint", s.endpoint); // 끊긴 기기 정리
    }
  }
  return ok;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const S = await secrets();

  // 학생이 누르는 "테스트 알림": 로그인한 본인에게만
  if (req.headers.get("x-cron-secret") !== S.cron_secret) {
    const tok = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const { data } = await sb.auth.getUser(tok);
    if (!data?.user) return json({ error: "forbidden" }, 403);
    const n = await sendTo(data.user.id, { title: "보리네 알림이 켜졌어요", body: "이렇게 과제·수업 알림이 와요.", tag: "test" });
    return json({ sent: n });
  }

  const q = new URL(req.url).searchParams, dry = q.get("dry") === "1";
  // 한국 시간 (점검용: dry=1&at=2026-12-12T17:30 으로 시각을 바꿔 볼 수 있음)
  const now = dry && q.get("at") ? new Date(q.get("at") + ":00Z") : new Date(Date.now() + 9 * 3600e3);
  const today = ymd(now), tomorrow = ymd(new Date(now.getTime() + 86400e3));
  const nowMin = now.getUTCHours() * 60 + now.getUTCMinutes();

  const { data: subs } = await sb.from("push_subs").select("user_id");
  const uids = [...new Set((subs || []).map((s: { user_id: string }) => s.user_id))];
  if (!uids.length) return json({ sent: 0, planned: [] });
  const { data: prefRows } = await sb.from("notif_prefs").select("*").in("user_id", uids);
  const P: Record<string, typeof DEF> = {};
  uids.forEach((u) => (P[u] = { ...DEF }));
  (prefRows || []).forEach((r: typeof DEF & { user_id: string }) => (P[r.user_id] = r));

  const msgs: Msg[] = [];
  const { data: res } = await sb.from("results")
    .select("assignment_id,student_id,status,created_at,assignments(subject,title,due)").in("student_id", uids);
  type R = { assignment_id: number; student_id: string; status: string; created_at: string | null; assignments: { subject: string; title: string; due: string } | null };
  const rows = (res || []) as unknown as R[];

  // 1) 새 과제 (최근 3시간 안에 받은 것)
  const since = new Date(now.getTime() - 9 * 3600e3 - 3 * 3600e3).toISOString();
  for (const r of rows) {
    const a = r.assignments;
    if (!a || !P[r.student_id].new_hw || !r.created_at || r.created_at < since || a.due < today) continue;
    msgs.push({ uid: r.student_id, key: `new:${r.assignment_id}:${r.student_id}`, title: "새 과제가 나왔어요",
      body: `[${a.subject}] ${a.title} · 마감 ${mdw(a.due)}`, tag: `hw${r.assignment_id}` });
  }

  // 2) 마감 알림 (정한 시각부터 2시간 안에 한 번, 아직 완료 안 한 과제만)
  for (const uid of uids) {
    const p = P[uid];
    if (!p.due_on || nowMin < p.due_hour * 60 || nowMin >= p.due_hour * 60 + 120) continue;
    const target = p.due_when === "prev" ? tomorrow : today;
    const xs = rows.filter((r) => r.student_id === uid && r.status === "todo" && r.assignments?.due === target);
    if (!xs.length) continue;
    const list = xs.slice(0, 4).map((r) => `[${r.assignments!.subject}] ${r.assignments!.title}`).join("\n") + (xs.length > 4 ? `\n외 ${xs.length - 4}개` : "");
    msgs.push({ uid, key: `due:${uid}:${target}:${p.due_when}`, title: `${p.due_when === "prev" ? "내일" : "오늘"} 마감 과제 ${xs.length}개`, body: list, tag: `due${target}` });
  }

  // 3) 수업 알림 (정규 + 보충, 결석 표시된 수업은 빼고)
  //    lesson_opts: "30","60","120","180" = 수업 N분 전 / "am:8" = 당일 오전 8시에 오늘 수업 / "pm:21" = 전날 오후 9시에 내일 수업
  const lu = uids.filter((u) => P[u].lesson_on && (P[u].lesson_opts || []).length);
  if (lu.length) {
    type O = { student_id: string; time: string; subject: string; start_month?: string | null; end_month?: string | null; extra?: boolean };
    const occOf = async (day: string) => {
      const d = new Date(day + "T00:00:00Z"), ym = day.slice(0, 7);
      const [{ data: sc }, { data: mk }, { data: ls }] = await Promise.all([
        sb.from("schedules").select("student_id,dow,time,subject,start_month,end_month").in("student_id", lu).eq("dow", d.getUTCDay()),
        sb.from("makeup_lessons").select("student_id,time,subject").in("student_id", lu).eq("date", day),
        sb.from("lessons").select("student_id,subject,attend").in("student_id", lu).eq("date", day),
      ]);
      const absent = (o: O) => (ls || []).some((l: { student_id: string; subject: string; attend: string | null }) => l.student_id === o.student_id && l.subject === o.subject && l.attend === "결석");
      return [
        ...((sc || []) as O[]).filter((x) => (!x.start_month || x.start_month <= ym) && (!x.end_month || x.end_month >= ym)),
        ...((mk || []) as O[]).map((x) => ({ ...x, extra: true })),
      ].filter((o) => !absent(o)).sort((a, b) => a.time.localeCompare(b.time));
    };
    const label = (o: O) => `${hm12(o.time)} ${o.subject}${o.extra ? " 보충" : ""}`;
    const occT = await occOf(today);
    const needTomorrow = lu.some((u) => (P[u].lesson_opts || []).some((x) => x.startsWith("pm:")));
    const occN = needTomorrow ? await occOf(tomorrow) : [];
    for (const uid of lu) {
      const opts = P[uid].lesson_opts || [];
      const mine = occT.filter((o) => o.student_id === uid);
      for (const opt of opts) {
        if (/^\d+$/.test(opt)) { // N분 전
          const mn = +opt;
          for (const o of mine) {
            const [h, m] = o.time.split(":").map(Number);
            const diff = h * 60 + m - nowMin;
            if (diff <= 0 || diff > mn + 2 || diff <= mn - 10) continue;
            const left = mn < 60 ? `${mn}분` : `${mn / 60}시간`;
            msgs.push({ uid, key: `les:${uid}:${today}:${o.subject}:${o.time}:${mn}`, title: `${o.subject} ${o.extra ? "보충수업" : "수업"} ${left} 전이에요`,
              body: `오늘 ${label(o)}`, tag: `les${today}${o.time}` });
          }
        } else if (opt.startsWith("am:")) { // 당일 아침
          const H = +opt.slice(3);
          if (nowMin < H * 60 || nowMin >= H * 60 + 60) continue;
          const left = mine.filter((o) => o.time > `${pad(H)}:00`);
          if (!left.length) continue;
          msgs.push({ uid, key: `am:${uid}:${today}`, title: `오늘 수업 ${left.length}개`, body: left.map(label).join("\n"), tag: `am${today}` });
        } else if (opt.startsWith("pm:")) { // 전날 저녁
          const H = +opt.slice(3);
          if (nowMin < H * 60 || nowMin >= H * 60 + 60) continue;
          const next = occN.filter((o) => o.student_id === uid);
          if (!next.length) continue;
          msgs.push({ uid, key: `pm:${uid}:${tomorrow}`, title: `내일 수업 ${next.length}개`, body: next.map(label).join("\n"), tag: `pm${tomorrow}` });
        }
      }
    }
  }

  if (dry) return json({ now: `${today} ${pad(Math.floor(nowMin / 60))}:${pad(nowMin % 60)}`, planned: msgs });

  // 같은 알림은 한 번만
  let sent = 0;
  if (msgs.length) {
    const { data: done } = await sb.from("push_log").select("key").in("key", msgs.map((m) => m.key));
    const seen = new Set((done || []).map((d: { key: string }) => d.key));
    for (const m of msgs) {
      if (seen.has(m.key)) continue;
      const { error } = await sb.from("push_log").insert({ key: m.key });
      if (error) continue; // 다른 실행이 먼저 보냄
      sent += await sendTo(m.uid, m);
    }
  }
  // 오래된 기록 정리
  await sb.from("push_log").delete().lt("created_at", new Date(Date.now() - 14 * 86400e3).toISOString());
  return json({ sent, planned: msgs.length });
});
