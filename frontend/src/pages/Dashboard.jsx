import { useState, useMemo, useRef, useCallback, useEffect } from "react";
import * as XLSX from "xlsx";
import { useAuth } from "../contexts/AuthContext";
import client from "../api/client";

// ─── Constants ────────────────────────────────────────────────────────────────
const BUCKETS = [
  { key:"vacation",     label:"Vacation",        color:"#009cbd", bg:"#e5f5fa", light:"#b3e0ee" },
  { key:"sick",         label:"Sick Days",        color:"#006d82", bg:"#e0f2f6", light:"#9fd5de" },
  { key:"personal",     label:"Personal Days",    color:"#b08a00", bg:"#fff8d6", light:"#ffe97a" },
  { key:"floatHoliday", label:"Floating Holiday", color:"#333333", bg:"#f0f0f0", light:"#d0d0d0" },
];

const TEAMS   = ["All","Project Management","Learning Strategy","Learning Tech","BDEV","Graphic Design","MR","eLearning","Unassigned"];
const ROLES_F = ["All","manager","employee"];

const STATUS_META = {
  pending:  { bg:"#FFF8E7", text:"#B76E00", dot:"#ffd000" },
  approved: { bg:"#E8F5EE", text:"#006d82", dot:"#009cbd" },
  denied:   { bg:"#FEECEC", text:"#C0392B", dot:"#E74C3C" },
};

const POLICY = {
  vacationAccrualStartMo: 6,
  otherEligibleDays:      90,
  vacationAccrualCapDays: 15,
  payPeriodsPerYear:      24,
  halfDaysAllowed:        true,
};

// ─── Helpers ──────────────────────────────────────────────────────────────────
const HUES = ["#009cbd","#006d82","#009cbd","#b08a00","#009cbd","#333333","#333333","#333333"];
const avC  = n => { let h=0; for(const c of n) h=(h*31+c.charCodeAt(0))%HUES.length; return HUES[h]; };
const ini  = n => n.split(" ").map(w=>w[0]).join("").toUpperCase().slice(0,2);
const fd   = s => new Date(s+"T00:00:00").toLocaleDateString("en-US",{month:"short",day:"numeric",year:"numeric"});
const fmt  = n => Number.isInteger(n) ? n : +n.toFixed(1);

function dbw(from, to) {
  let count=0;
  const cur=new Date(from+"T00:00:00"), end=new Date(to+"T00:00:00");
  while(cur<=end){ const d=cur.getDay(); if(d!==0&&d!==6) count++; cur.setDate(cur.getDate()+1); }
  return Math.max(1, count);
}

// Same rules as the server (backend/lib/policy.js). The server decides; this is the live preview.
function calcDays(from, to, o={}) {
  if(!from||!to||to<from) return 0;
  if(from===to) return (o.part&&o.part!=="full") ? 0.5 : dbw(from,to);
  return Math.max(0.5, dbw(from,to) - (o.halfFirst?0.5:0) - (o.halfLast?0.5:0));
}
const fdUTC = (s, long) => new Date(s+"T00:00:00Z").toLocaleDateString("en-US",{month:long?"long":"short",day:"numeric",year:"numeric",timeZone:"UTC"});
// Prefer the dates the server computed; same rule locally as a fallback.
const otherDate = e => e.otherEligibleDate || new Date(new Date(e.startDate+"T00:00:00Z").getTime()+POLICY.otherEligibleDays*86400000).toISOString().slice(0,10);
const vacDate   = e => { if(e.vacationStartDate) return e.vacationStartDate; const d=new Date(e.startDate+"T00:00:00Z"); d.setUTCMonth(d.getUTCMonth()+POLICY.vacationAccrualStartMo); return d.toISOString().slice(0,10); };
const pdfHalfFlags = r => { const h=r.halfDay, single=r.from===r.to; return { part: single ? ((h==="am"||h==="pm")?h:(r.days===0.5?"am":"full")) : "full", halfFirst: !single&&(h==="first"||h==="both"), halfLast: !single&&(h==="last"||h==="both") }; };
// Which days of a saved request are halves, read back from the server's note
const halfFromNote = r => { const n=(r.halfDayNote||"").toLowerCase(); if(r.from===r.to) return n.includes("morning")?"am":n.includes("afternoon")?"pm":null; const f=n.includes("first"), l=n.includes("last"); return f&&l?"both":f?"first":l?"last":null; };
const daysSince   = s => Math.floor((new Date()-new Date(s+"T00:00:00"))/86400000);
const todayISO    = () => new Date().toISOString().slice(0,10);
const vacEligible = e => !e.startDate || vacDate(e)   <= todayISO();
const othEligible = e => !e.startDate || otherDate(e) <= todayISO();

// Balances are per calendar year, so only this year's requests count against them.
const CUR_YEAR    = new Date().getFullYear();
const inCurYear   = r => (r.from||"").startsWith(String(CUR_YEAR));
const approvedIn  = (empId, bucket, reqs) => reqs.filter(r=>r.employeeId===empId&&r.bucket===bucket&&r.status==="approved"&&inCurYear(r));
const usedDays    = (empId, bucket, reqs) => approvedIn(empId,bucket,reqs).reduce((s,r)=>s+r.days, 0);

// Vacation this year = regular allotment + days rolled over from last year.
// Rolled-over days (max 5) must be used by March 31; whatever is left then is forfeited.
// Leave taken Jan 1 – Mar 31 uses the rolled-over days first.
function vacSummary(emp, reqs) {
  const regular  = emp.vacation?.total || 0;
  const carry    = emp.carryover?.total || 0;
  const deadline = emp.carryover?.deadline || `${CUR_YEAR}-03-31`;
  const mine     = approvedIn(emp.id, "vacation", reqs);
  const used     = mine.reduce((s,r)=>s+r.days, 0);
  const usedByDl = mine.filter(r=>r.from<=deadline).reduce((s,r)=>s+r.days, 0);
  const carryUsed = Math.min(carry, usedByDl);
  const expired   = todayISO() > deadline;
  const carryLeft      = expired ? 0 : carry - carryUsed;
  const carryForfeited = expired ? carry - carryUsed : 0;
  const total     = regular + carryUsed + carryLeft;
  return { regular, carry, deadline, carryUsed, carryLeft, carryForfeited, expired, used, total, remaining: total - used,
           regularRemaining: regular - (used - carryUsed) };
}
// Total / used for any bucket (vacation includes rolled-over days)
const bucketNums = (emp, key, reqs) => {
  if (key==="vacation") { const v=vacSummary(emp,reqs); return { total:v.total, used:v.used }; }
  return { total: emp[key]?.total || 0, used: usedDays(emp.id, key, reqs) };
};

// The 15-day accrual cap applies to the regular balance, not rolled-over days
const accrualPaused = (empId, emp, reqs) => vacSummary(emp, reqs).regularRemaining >= POLICY.vacationAccrualCapDays;

const IS = { width:"100%",padding:"9px 13px",borderRadius:9,border:"1px solid #DDD9D0",fontSize:13,fontFamily:"inherit",outline:"none",boxSizing:"border-box",background:"#f5fbfc" };
const LS = { display:"block",fontSize:11,fontWeight:600,color:"#888",marginBottom:5,textTransform:"uppercase",letterSpacing:"0.06em" };
const mkB = () => ({ vacation:{total:15}, sick:{total:5}, personal:{total:2}, floatHoliday:{total:1} });

// ─── Component ────────────────────────────────────────────────────────────────
export default function Dashboard() {
  const { user, logout } = useAuth();
  const isAdmin   = user?.role === "admin";
  const isManager = isAdmin || user?.role === "manager";

  const [employees,    setEmployees]    = useState([]);
  const [requests,     setRequests]     = useState([]);
  const [dataLoading,  setDataLoading]  = useState(true);
  const [tab,          setTab]          = useState("employees");
  const [teamF,        setTeamF]        = useState("All");
  const [roleF,        setRoleF]        = useState("All");
  const [statusF,      setStatusF]      = useState("all");
  const [bucketF,      setBucketF]      = useState("all");
  const [search,       setSearch]       = useState("");
  const [modal,        setModal]        = useState(null);
  const [detailEmp,    setDetailEmp]    = useState(null);
  const [bonusInput,   setBonusInput]   = useState("");
  const [importRows,   setImportRows]   = useState([]);
  const [importErr,    setImportErr]    = useState("");
  const [pdfParsing,   setPdfParsing]   = useState(false);
  const [pdfResult,    setPdfResult]    = useState(null);
  const [pdfError,     setPdfError]     = useState("");
  const [pdfData,      setPdfData]      = useState(null);   // base64 of the dropped PDF, saved with the request
  const [pdfBusyId,    setPdfBusyId]    = useState(null);
  const [editReq,      setEditReq]      = useState(null);   // request being changed: { r, from, to, part, halfFirst, halfLast, back }
  const [delConfirm,   setDelConfirm]   = useState(false);
  const [isDragging,   setIsDragging]   = useState(false);
  const [saving,       setSaving]       = useState(false);
  const [expandedBucket, setExpandedBucket] = useState(null);
  const [editEmp,      setEditEmp]      = useState(null);
  const [editForm,     setEditForm]     = useState(null);
  const [reqError,      setReqError]     = useState("");
  const [notice,        setNotice]       = useState("");
  const [confirmLeave,  setConfirmLeave] = useState(false);
  const [termDate,      setTermDate]     = useState("");
  const [rollYear,      setRollYear]     = useState(CUR_YEAR - 1);
  const [rollPreview,   setRollPreview]  = useState(null);
  const [rollError,     setRollError]    = useState("");
  const [rollDone,      setRollDone]     = useState("");
  const fileRef    = useRef();
  const pdfDropRef = useRef();

  const [nReq, setNReq] = useState({ employeeId:"", bucket:"vacation", from:"", to:"", note:"", part:"full", halfFirst:false, halfLast:false });
  const [nEmp, setNEmp] = useState({ name:"", role:"employee", department:"Project Management", startDate:"", accrualRate:3.33, email:"", ...mkB() });

  // ─── Data loading ───────────────────────────────────────────────────────────
  useEffect(() => {
    Promise.all([
      client.get('/employees', { params:{ includeFormer:true } }).then(r => r.data),
      client.get('/requests',  { params:{ includeFormer:true } }).then(r => r.data),
    ]).then(([emps, reqs]) => {
      setEmployees(emps);
      setRequests(reqs);
    }).catch(console.error)
      .finally(() => setDataLoading(false));
  }, []);

  // Terminated employees keep all their history but live in their own list (admin only),
  // out of the active employee list, requests and totals.
  const visEmps  = useMemo(() => employees.filter(e => e.active!==false), [employees]);
  const visReqs  = useMemo(() => requests.filter(r => r.employeeActive!==false), [requests]);
  const termEmps = useMemo(() => isAdmin ? employees.filter(e => e.active===false)
      .sort((a,b) => (b.endDate||"").localeCompare(a.endDate||"")) : [], [employees, isAdmin]);

  // ─── Stats ──────────────────────────────────────────────────────────────────
  const stats = useMemo(() => {
    const today = new Date().toISOString().split("T")[0];
    return {
      total:    visEmps.filter(e=>e.active!==false).length,
      pending:  visReqs.filter(r=>r.status==="pending").length,
      onLeave:  visReqs.filter(r=>r.status==="approved"&&r.from<=today&&r.to>=today).length,
      appMonth: visReqs.filter(r=>{ const m=new Date().getMonth(); return r.status==="approved"&&new Date(r.from).getMonth()===m; }).length,
    };
  }, [visEmps, visReqs]);

  // ─── Filtered lists ─────────────────────────────────────────────────────────
  const filtEmps = useMemo(() => visEmps.filter(e =>
    (teamF==="All" || e.department===teamF) &&
    (roleF==="All" || e.role===roleF) &&
    (e.name.toLowerCase().includes(search.toLowerCase()) || (e.department||"").toLowerCase().includes(search.toLowerCase()))
  ), [visEmps, teamF, roleF, search]);

  const filtTerm = useMemo(() => termEmps.filter(e =>
    e.name.toLowerCase().includes(search.toLowerCase()) || (e.department||"").toLowerCase().includes(search.toLowerCase())
  ), [termEmps, search]);

  const filtReqs = useMemo(() => visReqs.filter(r =>
    (statusF==="all" || r.status===statusF) &&
    (bucketF==="all" || r.bucket===bucketF) &&
    r.employeeName.toLowerCase().includes(search.toLowerCase())
  ).sort((a,b) => new Date(b.from)-new Date(a.from)), [visReqs, statusF, bucketF, search]);

  // ─── Actions ────────────────────────────────────────────────────────────────
  async function handleAction(id, action) {
    try {
      const res = await client.put(`/requests/${id}/${action}`);
      setRequests(prev => prev.map(r => r.id !== id ? r : res.data));
    } catch (err) { console.error(err); }
  }

  // ─── Request PDFs ───────────────────────────────────────────────────────────
  // Opens the signed form in a new tab. The tab is opened right away (so the
  // popup blocker allows it) and pointed at the short-lived link once we have it.
  async function openPdf(id) {
    setNotice("");
    const w = window.open("", "_blank");
    if (w) w.document.write("<p style='font-family:sans-serif;color:#555'>Opening PDF…</p>");
    try {
      const { data } = await client.get(`/requests/${id}/pdf`);
      if (w) w.location.href = data.url; else window.location.href = data.url;
    } catch (err) {
      if (w) w.close();
      setNotice("Couldn't open the PDF: " + (err.response?.data?.error || err.message));
    }
  }

  // Attach (or, for admins, replace) the signed form on an existing request.
  function attachPdf(id, file) {
    setNotice("");
    if (!file) return;
    if (file.type !== "application/pdf") { setNotice("Please choose a PDF file."); return; }
    const reader = new FileReader();
    reader.onload = async evt => {
      setPdfBusyId(id);
      try {
        const res = await client.put(`/requests/${id}/pdf`, { pdfBase64: evt.target.result.split(",")[1] }, { timeout: 60000 });
        setRequests(prev => prev.map(r => r.id !== id ? r : res.data));
      } catch (err) {
        setNotice("Couldn't attach the PDF: " + (err.response?.data?.error || err.message));
      } finally { setPdfBusyId(null); }
    };
    reader.readAsDataURL(file);
  }

  // View / Attach / Replace controls for one request
  function pdfControls(r) {
    const btn = { padding:"2px 8px", borderRadius:5, border:"1px solid #f0d98a", background:"#FFF8E7", color:"#8a5a00", fontSize:11, fontWeight:700, cursor:"pointer", fontFamily:"inherit", whiteSpace:"nowrap" };
    if (pdfBusyId === r.id) return <span style={{ fontSize:11, color:"#aaa" }}>Uploading…</span>;
    const picker = (label, title, style) => (
      <label title={title} style={{ ...btn, ...style }} onClick={e=>e.stopPropagation()}>
        {label}
        <input type="file" accept="application/pdf" style={{ display:"none" }} onChange={e=>{ attachPdf(r.id, e.target.files[0]); e.target.value=""; }}/>
      </label>
    );
    return (
      <span style={{ display:"inline-flex", gap:4, alignItems:"center" }}>
        {r.hasPdf && <button title="Open the signed request form" onClick={e=>{ e.stopPropagation(); openPdf(r.id); }} style={btn}>📄 View PDF</button>}
        {!r.hasPdf && isManager && picker("📎 Attach PDF", "Upload the signed request form", { background:"#fff", color:"#888", borderColor:"#ddd" })}
        {r.hasPdf && isAdmin && picker("↻", "Replace the PDF (the old file is kept in storage)", { background:"#fff", color:"#aaa", borderColor:"#eee", padding:"2px 6px" })}
      </span>
    );
  }

  // ─── Change / delete a request ──────────────────────────────────────────────
  // Managers (their team) and admins can change the dates, e.g. when someone takes
  // back part of their PTO. Admins can also delete a request. Freed days go back
  // into the balance right away.
  function openEditReq(r) {
    setNotice(""); setReqError(""); setDelConfirm(false);
    setEditReq({ r, from:r.from, to:r.to, ...pdfHalfFlags({ ...r, halfDay: halfFromNote(r) }), back: modal });
    setModal("editReq");
  }
  function closeEditReq() {
    const back = editReq?.back;
    setEditReq(null); setDelConfirm(false); setReqError("");
    setModal(back==="detail" && detailEmp ? "detail" : null);
  }
  async function saveEditReq() {
    setReqError("");
    const e = editReq;
    if (!e.from || !e.to) return setReqError("Choose a start and end date.");
    if (e.to < e.from)    return setReqError("The end date is before the start date.");
    setSaving(true);
    try {
      const one = e.from===e.to;
      const res = await client.put(`/requests/${e.r.id}`, {
        from:e.from, to:e.to, part: one ? e.part : undefined, halfFirst: !one && e.halfFirst, halfLast: !one && e.halfLast,
      });
      const { warning, ...row } = res.data;
      setRequests(prev => prev.map(x => x.id !== row.id ? x : row));
      const freed = e.r.days - row.days;
      setNotice(warning || (freed>0 ? `${row.employeeName}: ${fmt(freed)} day${freed!==1?"s":""} given back to ${bk(row.bucket).label.toLowerCase()}.` : ""));
      closeEditReq();
    } catch(err) { setReqError(err.response?.data?.error || err.message); }
    finally { setSaving(false); }
  }
  async function deleteReq() {
    setReqError(""); setSaving(true);
    const r = editReq.r;
    try {
      await client.delete(`/requests/${r.id}`);
      setRequests(prev => prev.filter(x => x.id !== r.id));
      setNotice(`Deleted ${r.employeeName}'s request (${r.from===r.to?fd(r.from):`${fd(r.from)} – ${fd(r.to)}`}). ${fmt(r.days)} day${r.days!==1?"s":""} given back.`);
      closeEditReq();
    } catch(err) { setReqError(err.response?.data?.error || err.message); }
    finally { setSaving(false); }
  }
  const editBtn = r => isManager && r.status!=="denied" && (
    <button title="Change the dates or delete this request" onClick={e=>{ e.stopPropagation(); openEditReq(r); }}
      style={{ padding:"2px 7px", borderRadius:5, border:"1px solid #ddd", background:"#fff", color:"#666", fontSize:11, cursor:"pointer", fontFamily:"inherit", whiteSpace:"nowrap" }}>✏️ Edit</button>
  );

  async function submitReq() {
    setReqError("");
    const emp = employees.find(e => e.id === parseInt(nReq.employeeId));
    if (!emp)                   return setReqError("Choose an employee.");
    if (!nReq.from || !nReq.to) return setReqError("Choose a start and end date.");
    if (nReq.to < nReq.from)    return setReqError("The end date is before the start date.");
    setSaving(true);
    try {
      // The server works out the day count; we only say which days are halves.
      const one = nReq.from===nReq.to;
      const res = await client.post('/requests', {
        userId: emp.id, bucket: nReq.bucket, from: nReq.from, to: nReq.to, note: nReq.note,
        part: one ? nReq.part : undefined, halfFirst: !one && nReq.halfFirst, halfLast: !one && nReq.halfLast,
      });
      const { warning, ...row } = res.data;
      setRequests(p => [row, ...p]);
      if (warning) setNotice(warning);
      setNReq({ employeeId:"", bucket:"vacation", from:"", to:"", note:"", part:"full", halfFirst:false, halfLast:false });
      setModal(null);
    } catch(err) { setReqError(err.response?.data?.error || err.message); }
    finally { setSaving(false); }
  }

  async function setEmpStatus(emp, active, endDate) {
    setSaving(true);
    try {
      const res = await client.patch(`/employees/${emp.id}/status`, active ? { active } : { active, endDate: endDate || todayISO() });
      setEmployees(prev => prev.map(e => e.id === emp.id ? res.data : e));
      if (detailEmp?.id === emp.id) setDetailEmp(res.data);
      closeModal();
    } catch(err) { setNotice(err.response?.data?.error || err.message); }
    finally { setSaving(false); }
  }

  async function submitEmp() {
    if (!nEmp.name || !nEmp.role || !nEmp.email) return;
    setSaving(true);
    try {
      const res = await client.post('/employees', nEmp);
      setEmployees(p => [...p, res.data]);
      setNEmp({ name:"", role:"employee", department:"Project Management", startDate:"", accrualRate:3.33, email:"", ...mkB() });
      setModal(null);
    } catch(err) { console.error(err); }
    finally { setSaving(false); }
  }

  async function addBonusDays(empId, days) {
    try {
      const res = await client.post('/bonus', { userId: empId, days: +days });
      const newTotal = res.data.newTotal;
      const update = e => e.id !== empId ? e : { ...e, vacation: { ...e.vacation, total: newTotal } };
      setEmployees(prev => prev.map(update));
      setDetailEmp(prev => prev ? update(prev) : prev);
      setBonusInput("");
    } catch(err) { console.error(err); }
  }

  // ─── Excel download ─────────────────────────────────────────────────────────
  // Everything the signed-in person can see: active employees with this year's
  // balances, terminated employees (admins), and all requests.
  function downloadExcel() {
    const mgrName = id => employees.find(e=>e.id===id)?.name || "";
    const balCols = (e) => {
      const v = vacSummary(e, requests);
      const row = {
        "Vacation Allotted": v.regular,
        [`Rolled Over from ${CUR_YEAR-1}`]: v.carry,
        "Rolled Over Left (use by Mar 31)": v.carryLeft,
        "Rolled Over Forfeited": v.carryForfeited,
        "Vacation Used": v.used,
        "Vacation Remaining": +v.remaining.toFixed(1),
      };
      for (const b of BUCKETS.filter(b=>b.key!=="vacation")) {
        const total = e[b.key]?.total || 0, used = usedDays(e.id, b.key, requests);
        row[`${b.label} Allotted`] = total; row[`${b.label} Used`] = used; row[`${b.label} Remaining`] = +(total-used).toFixed(1);
      }
      return row;
    };
    const person = e => ({ "Name": e.name, "Email": e.email, "Team": e.department || "", "Role": e.role, "Manager": mgrName(e.managerId),
                           "Hire Date": e.startDate || "", "Accrual Rate (hrs/period)": e.accrualRate });
    const sheet = (rows, empty) => {
      const ws = XLSX.utils.json_to_sheet(rows.length ? rows : [{ "": empty }]);
      const keys = Object.keys(rows[0] || { "": empty });
      ws["!cols"] = keys.map(k => ({ wch: Math.min(40, Math.max(k.length, ...rows.map(r => String(r[k] ?? "").length)) + 2) }));
      return ws;
    };

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, sheet(visEmps.map(e => ({ ...person(e), ...balCols(e) })), "No active employees"), `Active ${CUR_YEAR}`);
    if (isAdmin) {
      XLSX.utils.book_append_sheet(wb, sheet(termEmps.map(e => ({ ...person(e), "Termination Date": e.endDate || "", ...balCols(e) })), "No terminated employees"), "Terminated");
    }
    const reqRows = [...requests].sort((a,b)=>b.from.localeCompare(a.from)).map(r => ({
      "Employee": r.employeeName, "Employee Status": r.employeeActive===false ? "Terminated" : "Active",
      "Leave Type": bk(r.bucket).label, "From": r.from, "To": r.to, "Days": r.days, "Half Day": r.halfDayNote || "",
      "Status": r.status, "Note": r.note || "", "Source": r.source || "", "Submitted": r.createdAt ? String(r.createdAt).slice(0,10) : "",
    }));
    XLSX.utils.book_append_sheet(wb, sheet(reqRows, "No requests"), "Requests");
    XLSX.writeFile(wb, `Illuminate-PTO-${todayISO()}.xlsx`);
  }

  // ─── Year-end rollover (admin) ──────────────────────────────────────────────
  async function previewRollover() {
    setRollError(""); setRollDone(""); setRollPreview(null); setSaving(true);
    try { setRollPreview((await client.get('/rollover/preview', { params:{ fromYear: rollYear } })).data); }
    catch(err) { setRollError(err.response?.data?.error || err.message); }
    finally { setSaving(false); }
  }
  async function applyRollover() {
    setRollError(""); setSaving(true);
    try {
      const res = await client.post('/rollover', { fromYear: rollYear });
      setRollDone(`Saved rollover for ${res.data.employees} employees into ${res.data.toYear}.`);
      const emps = (await client.get('/employees', { params:{ includeFormer:true } })).data;
      setEmployees(emps);
    } catch(err) { setRollError(err.response?.data?.error || err.message); }
    finally { setSaving(false); }
  }

  // ─── XLSX import ────────────────────────────────────────────────────────────
  function handleXlsxFile(e) {
    const file = e.target.files[0]; if(!file) return;
    const reader = new FileReader();
    reader.onload = evt => {
      try {
        const wb = XLSX.read(evt.target.result, { type:"binary" });
        const ws = wb.Sheets[wb.SheetNames[0]];
        const rows = XLSX.utils.sheet_to_json(ws, { defval:"" });
        const parsed=[], errs=[];
        rows.forEach((row,i) => {
          const name=String(row["Name"]||"").trim(), role=String(row["Role"]||"").trim(), email=String(row["Email"]||"").trim();
          if(!name||!role||!email){ errs.push(`Row ${i+2}: missing Name/Role/Email`); return; }
          parsed.push({ name, role:role.toLowerCase(), email, department:String(row["Department"]||"").trim(), startDate:String(row["Start Date"]||"").trim(), accrualRate:+row["Accrual Rate"]||3.33,
            vacation:{total:+row["Vacation Total"]||0}, sick:{total:+row["Sick Total"]||5}, personal:{total:+row["Personal Total"]||2}, floatHoliday:{total:+row["Float Holiday Total"]||1},
          });
        });
        setImportErr(errs.length ? errs.slice(0,3).join(" · ")+(errs.length>3?` +${errs.length-3} more`:"") : "");
        setImportRows(parsed); e.target.value="";
      } catch { setImportErr("Could not parse file."); }
    };
    reader.readAsBinaryString(file);
  }

  async function confirmImport() {
    setSaving(true);
    try {
      const created = await Promise.all(importRows.map(r => client.post('/employees', r).then(res => res.data)));
      setEmployees(p => [...p, ...created]);
      setImportRows([]); setImportErr(""); setModal(null);
    } catch(err) { setImportErr("Import failed: " + (err.response?.data?.error || err.message)); }
    finally { setSaving(false); }
  }

  // ─── PDF ────────────────────────────────────────────────────────────────────
  const processPdfFile = useCallback(async (file) => {
    if (!file || file.type !== "application/pdf") { setPdfError("Please drop a PDF file."); return; }
    setPdfParsing(true); setPdfError(""); setPdfResult(null); setPdfData(null); setModal("pdf");
    const reader = new FileReader();
    reader.onload = async evt => {
      try {
        const base64Data = evt.target.result.split(",")[1];
        setPdfData(base64Data);
        const res = await client.post('/pdf/parse', { base64Data, employeeNames: employees.filter(e=>e.active!==false).map(e=>e.name) });
        setPdfResult(res.data);
      } catch { setPdfError("Could not parse the PDF. Check that the Anthropic key is configured."); }
      finally { setPdfParsing(false); }
    };
    reader.readAsDataURL(file);
  }, [employees]);

  function handlePdfInputChange(e) { processPdfFile(e.target.files[0]); e.target.value=""; }
  const onDragOver  = useCallback(e => { e.preventDefault(); setIsDragging(true); }, []);
  const onDragLeave = useCallback(e => { if(!e.currentTarget.contains(e.relatedTarget)) setIsDragging(false); }, []);
  const onDrop      = useCallback(e => { e.preventDefault(); setIsDragging(false); const f=e.dataTransfer.files[0]; if(f?.type==="application/pdf") processPdfFile(f); }, [processPdfFile]);

  async function confirmPdfRequest() {
    if (!pdfResult) return;
    const emp = employees.find(e=>e.name===pdfResult.matchedEmployee) || employees.find(e=>e.name.toLowerCase().includes((pdfResult.employeeName||"").toLowerCase()));
    if (!emp||!pdfResult.from||!pdfResult.to) return;
    setSaving(true);
    try {
      const res = await client.post('/requests', { userId:emp.id, bucket:pdfResult.bucket||"vacation", from:pdfResult.from, to:pdfResult.to, ...pdfHalfFlags(pdfResult), note:pdfResult.note||"", source:"pdf", pdfBase64:pdfData||undefined }, { timeout: 60000 });
      const { warning, ...row } = res.data;
      if (warning) setNotice(warning);
      setRequests(p => [row, ...p]);
      setPdfResult(null); setPdfError(""); setPdfData(null); setModal(null); setTab("requests"); setStatusF("pending");
    } catch(err) { setPdfError("Failed to save request: " + (err.response?.data?.error || err.message)); }
    finally { setSaving(false); }
  }

  const closeModal = () => { setModal(null); setImportRows([]); setImportErr(""); setPdfResult(null); setPdfError(""); setPdfParsing(false); setPdfData(null); setExpandedBucket(null); setBonusInput(""); setEditEmp(null); setEditForm(null); setReqError(""); setConfirmLeave(false); setTermDate(""); setRollPreview(null); setRollError(""); setRollDone(""); setEditReq(null); setDelConfirm(false); };

  function openEdit(e, emp) {
    e.stopPropagation();
    setEditEmp(emp);
    setEditForm({ name: emp.name, email: emp.email, role: emp.role, department: emp.department, startDate: emp.startDate || "", accrualRate: emp.accrualRate || 3.33, managerId: emp.managerId || "" });
    setModal("editEmp");
  }

  async function submitEditEmp() {
    if (!editForm.name || !editForm.email) return;
    setSaving(true);
    try {
      const res = await client.put(`/employees/${editEmp.id}`, editForm);
      setEmployees(prev => prev.map(e => e.id === editEmp.id ? res.data : e));
      if (detailEmp?.id === editEmp.id) setDetailEmp(res.data);
      closeModal();
    } catch(err) { console.error(err); }
    finally { setSaving(false); }
  }
  const bk = key => BUCKETS.find(b=>b.key===key) || BUCKETS[0];

  // ─── Loading state ──────────────────────────────────────────────────────────
  if (dataLoading) {
    return (
      <div style={{ fontFamily:"'Poppins',sans-serif", minHeight:"100vh", background:"#f0f8fa", display:"flex", alignItems:"center", justifyContent:"center" }}>
        <div style={{ textAlign:"center" }}>
          <div style={{ width:44, height:44, border:"4px solid #e5f5fa", borderTop:"4px solid #009cbd", borderRadius:"50%", margin:"0 auto 16px", animation:"spin 0.8s linear infinite" }}/>
          <p style={{ color:"#009cbd", fontWeight:600 }}>Loading PTO data…</p>
        </div>
      </div>
    );
  }

  // ─── Render ─────────────────────────────────────────────────────────────────
  return (
    <div onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDrop}
      style={{ fontFamily:"'Poppins',sans-serif", background:"#f0f8fa", minHeight:"100vh", position:"relative" }}>

      {isDragging && (
        <div style={{ position:"fixed", inset:0, zIndex:999, background:"rgba(0,156,189,0.1)", border:"3px dashed #ffd000", pointerEvents:"none", display:"flex", alignItems:"center", justifyContent:"center", backdropFilter:"blur(2px)" }}>
          <div style={{ background:"#fff", borderRadius:20, padding:"28px 44px", textAlign:"center", boxShadow:"0 20px 60px rgba(0,0,0,0.15)" }}>
            <p style={{ fontSize:44, margin:"0 0 8px" }}>📄</p>
            <p style={{ margin:0, fontFamily:"'Poppins',sans-serif", fontSize:20, color:"#111111" }}>Drop PDF to import request</p>
            <p style={{ margin:"5px 0 0", fontSize:12, color:"#aaa" }}>AI will extract employee, dates & leave type</p>
          </div>
        </div>
      )}

      {/* HEADER */}
      <div style={{ background:"#009cbd", padding:"0 28px", display:"flex", alignItems:"center", justifyContent:"space-between", height:62, position:"sticky", top:0, zIndex:50 }}>
        <div style={{ display:"flex", alignItems:"center", gap:10 }}>
          <span style={{ color:"#fff", fontSize:17, fontWeight:700, letterSpacing:"-0.02em" }}>illuminate</span>
          <span style={{ width:1, height:22, background:"rgba(255,255,255,0.2)", margin:"0 8px" }}/>
          <span style={{ color:"rgba(255,255,255,0.7)", fontSize:12, fontWeight:500, letterSpacing:"0.04em" }}>PTO Manager</span>
        </div>
        <div style={{ display:"flex", gap:7, alignItems:"center" }}>
          <span style={{ color:"rgba(255,255,255,0.7)", fontSize:12 }}>{user?.email}</span>
          <span style={{ color:"rgba(255,255,255,0.4)", fontSize:11, padding:"2px 7px", background:"rgba(255,255,255,0.1)", borderRadius:5, textTransform:"capitalize" }}>{user?.role}</span>
          <button onClick={() => { setPdfResult(null); setPdfError(""); setPdfParsing(false); setModal("pdf"); }} style={{ padding:"7px 13px", background:"rgba(0,156,189,0.1)", border:"1px solid rgba(0,156,189,0.5)", color:"#ffd000", borderRadius:8, cursor:"pointer", fontSize:12, fontWeight:600, fontFamily:"inherit" }}>📄 Import PDF</button>
          <button onClick={() => setModal("policy")} style={{ padding:"7px 13px", background:"rgba(255,255,255,0.15)", border:"1px solid rgba(255,255,255,0.3)", color:"#fff", borderRadius:8, cursor:"pointer", fontSize:12, fontFamily:"inherit", fontWeight:500 }}>📋 Policy</button>
          <button onClick={downloadExcel} title="Download employees, balances and requests as an Excel file" style={{ padding:"7px 13px", background:"rgba(255,255,255,0.15)", border:"1px solid rgba(255,255,255,0.3)", color:"#fff", borderRadius:8, cursor:"pointer", fontSize:12, fontFamily:"inherit", fontWeight:500 }}>⬇ Excel</button>
          {isAdmin && <button onClick={() => { setRollYear(CUR_YEAR-1); setModal("rollover"); }} title="Year-end vacation rollover" style={{ padding:"7px 13px", background:"rgba(255,255,255,0.15)", border:"1px solid rgba(255,255,255,0.3)", color:"#fff", borderRadius:8, cursor:"pointer", fontSize:12, fontFamily:"inherit", fontWeight:500 }}>🔁 Rollover</button>}
          {isAdmin && <button onClick={() => setModal("import")} style={{ padding:"7px 13px", background:"rgba(255,255,255,0.15)", border:"1px solid rgba(255,255,255,0.3)", color:"#fff", borderRadius:8, cursor:"pointer", fontSize:12, fontFamily:"inherit", fontWeight:500 }}>📥 Bulk Import</button>}
          {isAdmin && <button onClick={() => setModal("addEmp")} style={{ padding:"7px 13px", background:"rgba(255,255,255,0.15)", border:"1px solid rgba(255,255,255,0.3)", color:"#fff", borderRadius:8, cursor:"pointer", fontSize:12, fontFamily:"inherit", fontWeight:500 }}>+ Employee</button>}
          <button onClick={() => setModal("request")} style={{ padding:"7px 13px", background:"#ffd000", border:"none", color:"#111111", borderRadius:8, cursor:"pointer", fontSize:12, fontWeight:700, fontFamily:"inherit" }}>+ New Request</button>
          <button onClick={logout} style={{ padding:"7px 11px", background:"rgba(255,255,255,0.1)", border:"1px solid rgba(255,255,255,0.2)", color:"rgba(255,255,255,0.7)", borderRadius:8, cursor:"pointer", fontSize:12, fontFamily:"inherit" }}>Sign out</button>
        </div>
      </div>

      <div style={{ maxWidth:1320, margin:"0 auto", padding:"22px 20px" }}>

        {/* STATS */}
        <div style={{ display:"grid", gridTemplateColumns:"repeat(4,1fr)", gap:14, marginBottom:20 }}>
          {[{l:"Total Employees",v:stats.total,i:"👥",c:"#009cbd"},{l:"Pending Requests",v:stats.pending,i:"⏳",c:"#b08a00"},{l:"On Leave Today",v:stats.onLeave,i:"🏖️",c:"#006d82"},{l:"Approved This Month",v:stats.appMonth,i:"✅",c:"#333333"}].map(c=>(
            <div key={c.l} style={{ background:"#fff", borderRadius:14, padding:"16px 20px", boxShadow:"0 1px 4px rgba(0,0,0,0.05)", border:"1px solid #ECEAE5" }}>
              <div style={{ display:"flex", justifyContent:"space-between" }}>
                <div>
                  <p style={{ margin:0, fontSize:10, color:"#aaa", fontWeight:600, textTransform:"uppercase", letterSpacing:"0.04em" }}>{c.l}</p>
                  <p style={{ margin:"5px 0 0", fontSize:30, fontWeight:700, color:c.c, lineHeight:1 }}>{c.v}</p>
                </div>
                <span style={{ fontSize:20 }}>{c.i}</span>
              </div>
            </div>
          ))}
        </div>

        {/* BUCKET SUMMARY */}
        <div style={{ display:"grid", gridTemplateColumns:"repeat(4,1fr)", gap:14, marginBottom:20 }}>
          {BUCKETS.map(b => {
            const tu = visEmps.reduce((s,e) => s+bucketNums(e,b.key,requests).used, 0);
            const ta = visEmps.reduce((s,e) => s+bucketNums(e,b.key,requests).total, 0);
            const pct = ta ? Math.round(tu/ta*100) : 0;
            return (
              <div key={b.key} style={{ background:b.bg, borderRadius:14, padding:"14px 18px", border:`1px solid ${b.light}` }}>
                <p style={{ margin:0, fontSize:10, fontWeight:700, color:b.color, textTransform:"uppercase", letterSpacing:"0.05em" }}>{b.label}</p>
                <p style={{ margin:"3px 0 7px", fontSize:20, fontWeight:700, color:b.color }}>{fmt(tu)}<span style={{ fontSize:12, fontWeight:400, opacity:0.6 }}>/{fmt(ta)}d</span></p>
                <div style={{ height:5, background:"rgba(255,255,255,0.55)", borderRadius:99, overflow:"hidden" }}>
                  <div style={{ width:`${pct}%`, height:"100%", background:b.color, borderRadius:99 }}/>
                </div>
                <p style={{ margin:"4px 0 0", fontSize:11, color:b.color, opacity:0.75 }}>{pct}% utilized</p>
              </div>
            );
          })}
        </div>

        {/* TABS */}
        <div style={{ display:"flex", gap:4, marginBottom:14, background:"#d8eef3", borderRadius:10, padding:4, width:"fit-content" }}>
          {[["employees","👥 Employees"],["requests",`📋 Requests${stats.pending>0?` (${stats.pending})`:""}`],...(isAdmin?[["terminated",`🗂 Terminated (${termEmps.length})`]]:[])].map(([t,l])=>(
            <button key={t} onClick={()=>setTab(t)} style={{ padding:"8px 20px", borderRadius:7, border:"none", cursor:"pointer", fontSize:13, fontWeight:600, fontFamily:"inherit", background:tab===t?"#009cbd":"transparent", color:tab===t?"#fff":"#555", boxShadow:tab===t?"0 1px 4px rgba(0,0,0,0.1)":"none", transition:"all 0.15s" }}>{l}</button>
          ))}
        </div>

        {notice && <div style={{ padding:"10px 14px", background:"#FFF8E7", border:"1px solid #f0d98a", borderRadius:9, color:"#8a5a00", fontSize:13, marginBottom:12, display:"flex", justifyContent:"space-between", gap:12 }}><span>⚠️ {notice}</span><button onClick={()=>setNotice("")} style={{ background:"none", border:"none", cursor:"pointer", color:"#8a5a00" }}>✕</button></div>}
        {/* FILTERS */}
        <div style={{ display:"flex", gap:8, marginBottom:14, alignItems:"center", flexWrap:"wrap" }}>
          <div style={{ position:"relative", maxWidth:260 }}>
            <span style={{ position:"absolute", left:10, top:"50%", transform:"translateY(-50%)", color:"#ccc", fontSize:13 }}>🔍</span>
            <input value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search…" style={{ width:220, padding:"8px 12px 8px 30px", borderRadius:9, border:"1px solid #DDD9D0", background:"#fff", fontSize:13, fontFamily:"inherit", outline:"none" }}/>
          </div>
          {tab==="employees" ? (
            <>
              <div style={{ display:"flex", gap:4, flexWrap:"wrap" }}>
                {TEAMS.map(d=><button key={d} onClick={()=>setTeamF(d)} style={{ padding:"6px 11px", borderRadius:7, border:"1px solid", fontSize:11, fontWeight:500, cursor:"pointer", fontFamily:"inherit", background:teamF===d?"#009cbd":"#fff", color:teamF===d?"#fff":"#666", borderColor:teamF===d?"#009cbd":"#b8dde5" }}>{d}</button>)}
              </div>
              <span style={{ color:"#ddd" }}>|</span>
              {ROLES_F.map(r=><button key={r} onClick={()=>setRoleF(r)} style={{ padding:"6px 11px", borderRadius:7, border:"1px solid", fontSize:11, fontWeight:500, cursor:"pointer", fontFamily:"inherit", background:roleF===r?"#009cbd":"#fff", color:roleF===r?"#fff":"#666", borderColor:roleF===r?"#009cbd":"#b8dde5", textTransform:"capitalize" }}>{r}</button>)}
            </>
          ) : tab==="terminated" ? (
            <span style={{ fontSize:12, color:"#888" }}>People who have left Illuminate. Their history is kept; they can't sign in and don't count in totals.</span>
          ) : (
            <div style={{ display:"flex", gap:5, flexWrap:"wrap", alignItems:"center" }}>
              {["all","pending","approved","denied"].map(s=><button key={s} onClick={()=>setStatusF(s)} style={{ padding:"6px 11px", borderRadius:7, border:"1px solid", fontSize:11, fontWeight:500, cursor:"pointer", fontFamily:"inherit", textTransform:"capitalize", background:statusF===s?"#009cbd":"#fff", color:statusF===s?"#fff":"#666", borderColor:statusF===s?"#009cbd":"#b8dde5" }}>{s}</button>)}
              <span style={{ color:"#ddd" }}>|</span>
              {[{key:"all",label:"All"},...BUCKETS].map(({key,label,color})=><button key={key} onClick={()=>setBucketF(key)} style={{ padding:"6px 11px", borderRadius:7, border:"1px solid", fontSize:11, fontWeight:500, cursor:"pointer", fontFamily:"inherit", background:bucketF===key?(color||"#111111"):"#fff", color:bucketF===key?"#fff":"#666", borderColor:bucketF===key?(color||"#111111"):"#b8dde5" }}>{label}</button>)}
            </div>
          )}
        </div>

        {/* EMPLOYEES TABLE */}
        {tab==="employees" && (
          <div style={{ background:"#fff", borderRadius:16, border:"1px solid #ECEAE5", overflow:"hidden", boxShadow:"0 1px 4px rgba(0,0,0,0.04)" }}>
            <table style={{ width:"100%", borderCollapse:"collapse" }}>
              <thead><tr style={{ background:"#f5fbfc", borderBottom:"1px solid #ECEAE5" }}>
                {["Employee","Team","Accrual Rate","Vacation","Sick Days","Personal Days","Float Holiday"].map(h=>(
                  <th key={h} style={{ padding:"11px 14px", textAlign:"left", fontSize:10, fontWeight:700, color:"#aaa", textTransform:"uppercase", letterSpacing:"0.06em" }}>{h}</th>
                ))}
              </tr></thead>
              <tbody>
                {filtEmps.map((emp,i) => (
                  <tr key={emp.id} style={{ borderBottom:i<filtEmps.length-1?"1px solid #F2F0EB":"none", cursor:"pointer" }}
                    onClick={() => { setDetailEmp(emp); setModal("detail"); setExpandedBucket(null); }}
                    onMouseEnter={e=>e.currentTarget.style.background="#f5fbfc"}
                    onMouseLeave={e=>e.currentTarget.style.background="transparent"}>
                    <td style={{ padding:"12px 14px" }}>
                      <div style={{ display:"flex", alignItems:"center", gap:10 }}>
                        <div style={{ width:34, height:34, borderRadius:"50%", background:avC(emp.name), display:"flex", alignItems:"center", justifyContent:"center", color:"#fff", fontWeight:700, fontSize:11, flexShrink:0 }}>{ini(emp.name)}</div>
                        <div>
                          <div style={{ display:"flex", alignItems:"center", gap:5 }}>
                            <p style={{ margin:0, fontWeight:600, fontSize:13, color:"#111111" }}>{emp.name}</p>
                            {isAdmin && (
                              <button onClick={e => openEdit(e, emp)}
                                title="Edit employee"
                                style={{ background:"none", border:"none", cursor:"pointer", padding:"2px 5px", fontSize:12, color:"#009cbd", borderRadius:5, lineHeight:1, opacity:0.45, transition:"opacity 0.15s" }}
                                onMouseEnter={e => e.currentTarget.style.opacity=1}
                                onMouseLeave={e => e.currentTarget.style.opacity=0.45}>✏️</button>
                            )}
                          </div>
                          <div style={{ display:"flex", gap:4, marginTop:2, flexWrap:"wrap" }}>
                            <span style={{ fontSize:10, color:"#aaa", textTransform:"capitalize" }}>{emp.role}</span>
                            {emp.active===false && <span style={{ fontSize:9, fontWeight:700, background:"#eee", color:"#777", padding:"1px 5px", borderRadius:4 }}>Former{emp.endDate?` · left ${fdUTC(emp.endDate)}`:""}</span>}
                            {!vacEligible(emp) && <span style={{ fontSize:9, fontWeight:700, background:"#FFF8E7", color:"#B76E00", padding:"1px 5px", borderRadius:4 }}>Vac accrual starts {fdUTC(vacDate(emp))}</span>}
                            {!othEligible(emp) && <span style={{ fontSize:9, fontWeight:700, background:"#F3E8F7", color:"#009cbd", padding:"1px 5px", borderRadius:4 }}>Eligible {fdUTC(otherDate(emp))}</span>}
                          </div>
                        </div>

                      </div>
                    </td>
                    <td style={{ padding:"12px 14px" }}>
                      <span style={{ padding:"3px 8px", borderRadius:5, background:"#e4f4f8", fontSize:11, fontWeight:500, color:"#555" }}>{emp.department}</span>
                    </td>
                    <td style={{ padding:"12px 14px" }}>
                      <span style={{ fontSize:12, fontWeight:600, color:emp.accrualRate>=5?"#009cbd":"#006d82" }}>{emp.accrualRate} hrs/period</span>
                    </td>
                    {BUCKETS.map(b => {
                      const { used, total } = bucketNums(emp, b.key, requests);
                      const rem   = +(total-used).toFixed(1), pct = total ? Math.min(used/total,1) : 0;
                      const isNeg = rem<0;
                      const paused    = b.key==="vacation" && accrualPaused(emp.id,emp,requests);
                      const ineligible = b.key==="vacation" ? !vacEligible(emp) : !othEligible(emp);
                      const v = b.key==="vacation" ? vacSummary(emp, requests) : null;
                      return (
                        <td key={b.key} style={{ padding:"12px 14px" }}>
                          <div style={{ minWidth:110 }}>
                            <div style={{ display:"flex", justifyContent:"space-between", marginBottom:3, alignItems:"center" }}>
                              <span style={{ fontSize:11, fontWeight:600, color:ineligible?"#bbb":b.color }}>{fmt(used)}/{fmt(total)}d</span>
                              <span style={{ fontSize:11, fontWeight:700, color:isNeg?"#C0392B":rem===0?"#E74C3C":rem<=1?"#ffd000":"#009cbd" }}>{isNeg?"⚠ ":""}{fmt(rem)}</span>
                            </div>
                            <div style={{ height:5, background:ineligible?"#d8eef3":b.light, borderRadius:99, overflow:"hidden" }}>
                              <div style={{ width:`${Math.min(Math.abs(pct)*100,100)}%`, height:"100%", background:ineligible?"#ccc":isNeg?"#E74C3C":b.color, borderRadius:99 }}/>
                            </div>
                            {paused     && <span style={{ fontSize:9, fontWeight:700, color:"#B76E00", display:"block", marginTop:3 }}>⏸ Accrual paused</span>}
                            {ineligible && <span style={{ fontSize:9, color:"#bbb", display:"block", marginTop:3 }}>Not yet eligible</span>}
                            {v && v.carryLeft>0      && <span style={{ fontSize:9, fontWeight:700, color:"#006d82", display:"block", marginTop:3 }}>↻ {fmt(v.carryLeft)}d rolled over · use by {fdUTC(v.deadline)}</span>}
                            {v && v.carryForfeited>0 && <span style={{ fontSize:9, color:"#C0392B", display:"block", marginTop:3 }}>{fmt(v.carryForfeited)}d rollover forfeited</span>}
                          </div>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
            {filtEmps.length===0 && <div style={{ padding:40, textAlign:"center", color:"#ccc" }}>No employees found</div>}
            <div style={{ padding:"10px 16px", background:"#f5fbfc", borderTop:"1px solid #F0EDE8", fontSize:11, color:"#aaa" }}>
              {filtEmps.length} employee{filtEmps.length!==1?"s":""} · Click any row to see full PTO breakdown
            </div>
          </div>
        )}

        {/* TERMINATED (admin) */}
        {tab==="terminated" && isAdmin && (
          <div style={{ background:"#fff", borderRadius:16, border:"1px solid #ECEAE5", overflow:"hidden", boxShadow:"0 1px 4px rgba(0,0,0,0.04)" }}>
            <table style={{ width:"100%", borderCollapse:"collapse" }}>
              <thead><tr style={{ background:"#f5fbfc", borderBottom:"1px solid #ECEAE5" }}>
                {["Employee","Team","Hire Date","Termination Date",`Vacation Left (${CUR_YEAR})`,""].map(h=>(
                  <th key={h} style={{ padding:"11px 14px", textAlign:"left", fontSize:10, fontWeight:700, color:"#aaa", textTransform:"uppercase", letterSpacing:"0.06em" }}>{h}</th>
                ))}
              </tr></thead>
              <tbody>
                {filtTerm.map((emp,i) => {
                  const v = vacSummary(emp, requests);
                  return (
                    <tr key={emp.id} style={{ borderBottom:i<filtTerm.length-1?"1px solid #F2F0EB":"none", cursor:"pointer" }}
                      onClick={() => { setDetailEmp(emp); setModal("detail"); setExpandedBucket(null); }}
                      onMouseEnter={e=>e.currentTarget.style.background="#f5fbfc"}
                      onMouseLeave={e=>e.currentTarget.style.background="transparent"}>
                      <td style={{ padding:"12px 14px" }}>
                        <div style={{ display:"flex", alignItems:"center", gap:10 }}>
                          <div style={{ width:34, height:34, borderRadius:"50%", background:"#bbb", display:"flex", alignItems:"center", justifyContent:"center", color:"#fff", fontWeight:700, fontSize:11, flexShrink:0 }}>{ini(emp.name)}</div>
                          <div>
                            <p style={{ margin:0, fontWeight:600, fontSize:13, color:"#555" }}>{emp.name}</p>
                            <span style={{ fontSize:10, color:"#aaa" }}>{emp.email}</span>
                          </div>
                        </div>
                      </td>
                      <td style={{ padding:"12px 14px", fontSize:12, color:"#666" }}>{emp.department||"—"}</td>
                      <td style={{ padding:"12px 14px", fontSize:12, color:"#666" }}>{emp.startDate?fdUTC(emp.startDate):"—"}</td>
                      <td style={{ padding:"12px 14px" }}><span style={{ fontSize:11, fontWeight:700, background:"#FEECEC", color:"#C0392B", padding:"3px 8px", borderRadius:5 }}>{emp.endDate?fdUTC(emp.endDate):"—"}</span></td>
                      <td style={{ padding:"12px 14px", fontSize:12, fontWeight:600, color:v.remaining<0?"#C0392B":"#009cbd" }}>{fmt(+v.remaining.toFixed(1))} days</td>
                      <td style={{ padding:"12px 14px", textAlign:"right" }}>
                        <button onClick={e=>{ e.stopPropagation(); setEmpStatus(emp,true); }} disabled={saving}
                          style={{ border:"1px solid #b8dde5", background:"#fff", color:"#006d82", borderRadius:6, padding:"5px 11px", cursor:"pointer", fontSize:12, fontWeight:600, fontFamily:"inherit" }}>Reactivate</button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {filtTerm.length===0 && <div style={{ padding:40, textAlign:"center", color:"#ccc" }}>No terminated employees</div>}
            <div style={{ padding:"10px 16px", background:"#f5fbfc", borderTop:"1px solid #F0EDE8", fontSize:11, color:"#aaa" }}>
              {filtTerm.length} terminated · To terminate someone, click ✏️ next to their name on the Employees tab
            </div>
          </div>
        )}

        {/* REQUESTS */}
        {tab==="requests" && (
          <div style={{ display:"flex", flexDirection:"column", gap:9 }}>
            {filtReqs.map(req => {
              const sc=STATUS_META[req.status]||STATUS_META.pending, b=bk(req.bucket);
              return (
                <div key={req.id} style={{ background:"#fff", borderRadius:13, border:"1px solid #ECEAE5", padding:"14px 20px", boxShadow:"0 1px 3px rgba(0,0,0,0.04)", transition:"box-shadow 0.15s,transform 0.15s" }}
                  onMouseEnter={e=>{e.currentTarget.style.boxShadow="0 4px 16px rgba(0,0,0,0.09)";e.currentTarget.style.transform="translateY(-1px)"}}
                  onMouseLeave={e=>{e.currentTarget.style.boxShadow="0 1px 3px rgba(0,0,0,0.04)";e.currentTarget.style.transform="none"}}>
                  <div style={{ display:"flex", alignItems:"center", justifyContent:"space-between", flexWrap:"wrap", gap:10 }}>
                    <div style={{ display:"flex", alignItems:"center", gap:12 }}>
                      <div style={{ width:36, height:36, borderRadius:"50%", background:avC(req.employeeName), display:"flex", alignItems:"center", justifyContent:"center", color:"#fff", fontWeight:700, fontSize:12 }}>{ini(req.employeeName)}</div>
                      <div>
                        <div style={{ display:"flex", alignItems:"center", gap:7 }}>
                          <p style={{ margin:0, fontWeight:600, fontSize:14, color:"#111111" }}>{req.employeeName}</p>
                          {req.employeeActive===false && <span style={{ padding:"2px 6px", background:"#eee", borderRadius:4, fontSize:10, fontWeight:700, color:"#777" }}>Former</span>}
                          {req.source==="pdf" && !req.hasPdf && <span title="Imported from a PDF (file not saved)" style={{ padding:"2px 6px", background:"#FFF8E7", borderRadius:4, fontSize:10, fontWeight:700, color:"#B76E00" }}>📄 PDF</span>}
                          {pdfControls(req)}
                          {editBtn(req)}
                        </div>
                        <p style={{ margin:"2px 0 0", fontSize:11, color:"#aaa" }}>{fmt(req.days)} day{req.days!==1?"s":""}{req.halfDayNote?` (${req.halfDayNote})`:""} · {req.from!==req.to?`${fd(req.from)} – ${fd(req.to)}`:fd(req.from)}</p>
                      </div>
                    </div>
                    <div style={{ display:"flex", alignItems:"center", gap:8, flexWrap:"wrap" }}>
                      <span style={{ padding:"3px 10px", borderRadius:6, background:b.bg, fontSize:11, fontWeight:700, color:b.color }}>{b.label}</span>
                      {req.note && <span style={{ fontSize:12, color:"#aaa", fontStyle:"italic" }}>"{req.note}"</span>}
                      <div style={{ display:"flex", alignItems:"center", gap:5, padding:"4px 10px", borderRadius:7, background:sc.bg }}>
                        <div style={{ width:6, height:6, borderRadius:"50%", background:sc.dot }}/>
                        <span style={{ fontSize:11, fontWeight:600, color:sc.text, textTransform:"capitalize" }}>{req.status}</span>
                      </div>
                      {isManager && req.status==="pending" && (
                        <div style={{ display:"flex", gap:5 }}>
                          <button onClick={()=>handleAction(req.id,"approve")} style={{ padding:"5px 12px", background:"#E8F5EE", border:"none", color:"#006d82", borderRadius:6, cursor:"pointer", fontSize:12, fontWeight:600, fontFamily:"inherit" }}>Approve</button>
                          <button onClick={()=>handleAction(req.id,"deny")}    style={{ padding:"5px 12px", background:"#FEECEC", border:"none", color:"#C0392B", borderRadius:6, cursor:"pointer", fontSize:12, fontWeight:600, fontFamily:"inherit" }}>Deny</button>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
            {filtReqs.length===0 && <div style={{ padding:60, textAlign:"center", background:"#fff", borderRadius:16, border:"1px solid #ECEAE5" }}><p style={{ fontSize:36, margin:"0 0 10px" }}>📭</p><p style={{ margin:0, color:"#ccc", fontWeight:600 }}>No requests found</p></div>}
          </div>
        )}
      </div>

      {/* MODALS */}
      {modal && (
        <div style={{ position:"fixed", inset:0, background:"rgba(0,0,0,0.5)", display:"flex", alignItems:"center", justifyContent:"center", zIndex:200, backdropFilter:"blur(5px)", padding:20 }}>

          {/* POLICY */}
          {modal==="policy" && (
            <div style={{ background:"#fff", borderRadius:20, padding:28, width:520, maxHeight:"90vh", overflowY:"auto", boxShadow:"0 20px 60px rgba(0,0,0,0.2)" }}>
              <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:22 }}>
                <h2 style={{ margin:0, fontSize:20 }}>📋 Illuminate PTO Policy</h2>
                <button onClick={closeModal} style={{ background:"none", border:"none", fontSize:18, cursor:"pointer", color:"#aaa" }}>✕</button>
              </div>
              {[
                { title:"Vacation Accrual", color:"#009cbd", bg:"#E8F5EE", light:"#C8E6D5", items:["Accrues at your personal rate per pay period (semi-monthly: 15th & last day of month, 24 periods/year)","Accrual begins 6 months after hire date","Accrual pauses once balance reaches 15 days — resumes when days are used","Vacation can go negative (borrowing against future accrual)","Cannot be cashed out","Bonus days may be awarded above the cap by management"] },
                { title:"Half Days", color:"#009cbd", bg:"#E8F5EE", light:"#C8E6D5", items:["Half days (0.5) are allowed for every leave type","Single day: choose morning off or afternoon off","Several days: the first and/or last day can be a half day","Only business days (Mon–Fri) count"] },
                { title:"Vacation Rollover", color:"#006d82", bg:"#E3EEF7", light:"#B8D4EA", items:["Up to 5 unused vacation days roll over to the following year","Rolled-over days must be used by March 31 — use it or lose it","Vacation taken January 1 – March 31 uses rolled-over days first","Rolled-over days left after March 31 are forfeited (no cash out)","A negative balance at year end rolls over as 0"] },
                { title:"Sick Days",         color:"#006d82", bg:"#E3EEF7", light:"#B8D4EA", items:["5 sick days granted per year, reset to 0 on January 1","Eligible to use after 90 days of employment","Do not roll over — unused days are forfeited at year end","Cannot go negative"] },
                { title:"Personal Days",     color:"#009cbd", bg:"#F3E8F7", light:"#DDB8EB", items:["2 personal days granted per year, reset to 0 on January 1","Eligible to use after 90 days of employment","Do not roll over — unused days are forfeited at year end","Cannot go negative"] },
                { title:"Floating Holiday",  color:"#b08a00", bg:"#FAEEE8", light:"#F0C4AE", items:["1 floating holiday granted per year","Employee chooses when to use it","Must be used by December 31 or it is forfeited","Does not roll over, cannot go negative","Eligible to use after 90 days of employment"] },
                { title:"Day Counting",      color:"#333333", bg:"#f0f8fa", light:"#d8eef3", items:["All PTO requests count business days only (Monday–Friday)","Weekends within a request window are not counted","Applies to all buckets"] },
              ].map(section => (
                <div key={section.title} style={{ marginBottom:16, borderRadius:12, border:`1px solid ${section.light}`, overflow:"hidden" }}>
                  <div style={{ padding:"10px 14px", background:section.bg }}><p style={{ margin:0, fontWeight:700, fontSize:13, color:section.color }}>{section.title}</p></div>
                  <div style={{ padding:"10px 14px", background:"#fff" }}>
                    {section.items.map((item,i) => (
                      <div key={i} style={{ display:"flex", gap:8, marginBottom:i<section.items.length-1?6:0 }}>
                        <span style={{ color:section.color, fontWeight:700, flexShrink:0, marginTop:1 }}>·</span>
                        <span style={{ fontSize:12, color:"#444", lineHeight:1.5 }}>{item}</span>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* EMPLOYEE DETAIL */}
          {modal==="detail" && detailEmp && (
            <div style={{ background:"#fff", borderRadius:20, padding:28, width:500, maxHeight:"90vh", overflowY:"auto", boxShadow:"0 20px 60px rgba(0,0,0,0.2)" }}>
              <div style={{ display:"flex", justifyContent:"space-between", alignItems:"flex-start", marginBottom:20 }}>
                <div style={{ display:"flex", alignItems:"center", gap:12 }}>
                  <div style={{ width:44, height:44, borderRadius:"50%", background:avC(detailEmp.name), display:"flex", alignItems:"center", justifyContent:"center", color:"#fff", fontWeight:700, fontSize:15 }}>{ini(detailEmp.name)}</div>
                  <div>
                    <h2 style={{ margin:0, fontSize:19 }}>{detailEmp.name}</h2>
                    <p style={{ margin:0, fontSize:12, color:"#888", textTransform:"capitalize" }}>{detailEmp.role} · {detailEmp.department}</p>
                  </div>
                </div>
                <button onClick={closeModal} style={{ background:"none", border:"none", fontSize:18, cursor:"pointer", color:"#aaa" }}>✕</button>
              </div>
              <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr 1fr", gap:9, marginBottom:14 }}>
                {[["Hire Date",detailEmp.startDate||"—"],["Accrual Rate",(detailEmp.accrualRate||3.33)+" hrs/period"],["Role",detailEmp.role||"—"]].map(([k,v])=>(
                  <div key={k} style={{ padding:"10px 12px", background:"#f5fbfc", borderRadius:9, border:"1px solid #F0EDE8" }}>
                    <p style={{ margin:0, fontSize:10, fontWeight:600, color:"#bbb", textTransform:"uppercase" }}>{k}</p>
                    <p style={{ margin:"2px 0 0", fontSize:13, fontWeight:600, color:"#333", textTransform:"capitalize" }}>{v}</p>
                  </div>
                ))}
              </div>
              {(!vacEligible(detailEmp)||!othEligible(detailEmp)) && (
                <div style={{ padding:"10px 13px", background:"#FFF8E7", borderRadius:9, border:"1px solid #FDECC8", marginBottom:14 }}>
                  {!vacEligible(detailEmp) && <p style={{ margin:0, fontSize:12, color:"#B76E00" }}>⏳ <b>Vacation accrual</b> starts {fdUTC(vacDate(detailEmp), true)}</p>}
                  {!othEligible(detailEmp) && <p style={{ margin:!vacEligible(detailEmp)?"4px 0 0":0, fontSize:12, color:"#B76E00" }}>⏳ <b>Sick / Personal / Float</b> eligible from {fdUTC(otherDate(detailEmp), true)}</p>}
                </div>
              )}
              {isManager && (
                <div style={{ padding:"12px 14px", background:"#f5fbfc", borderRadius:10, border:"1px solid #ECEAE5", marginBottom:14 }}>
                  <p style={{ margin:"0 0 8px", fontSize:11, fontWeight:700, color:"#888", textTransform:"uppercase", letterSpacing:"0.06em" }}>🎁 Award Bonus Vacation Days</p>
                  <div style={{ display:"flex", gap:8 }}>
                    <input type="number" min="0.5" step="0.5" placeholder="# of days" value={bonusInput} onChange={e=>setBonusInput(e.target.value)} style={{ ...IS, flex:1 }}/>
                    <button onClick={()=>bonusInput&&+bonusInput>0&&addBonusDays(detailEmp.id,+bonusInput)} style={{ padding:"9px 16px", background:"#009cbd", border:"none", color:"#fff", borderRadius:9, cursor:"pointer", fontSize:12, fontWeight:600, fontFamily:"inherit", whiteSpace:"nowrap" }}>Add Days</button>
                  </div>
                  <p style={{ margin:"6px 0 0", fontSize:11, color:"#aaa" }}>Adds to their vacation total above the standard accrual cap.</p>
                </div>
              )}
              {detailEmp.active===false && (
                <div style={{ padding:"10px 13px", background:"#FEECEC", borderRadius:9, border:"1px solid #F5C6C6", marginBottom:14, fontSize:12, color:"#C0392B" }}>
                  🗂 <b>Terminated</b>{detailEmp.endDate?` on ${fdUTC(detailEmp.endDate, true)}`:""}. History is kept for reporting.
                </div>
              )}
              {notice && <div style={{ padding:"9px 12px", background:"#FFF8E7", border:"1px solid #f0d98a", borderRadius:9, color:"#8a5a00", fontSize:12, marginBottom:12, display:"flex", justifyContent:"space-between", gap:10 }}><span>⚠️ {notice}</span><button onClick={()=>setNotice("")} style={{ background:"none", border:"none", cursor:"pointer", color:"#8a5a00" }}>✕</button></div>}
              <p style={{ margin:"0 0 8px", fontSize:11, color:"#aaa" }}>Balances for {CUR_YEAR} · click a type to see dates{requests.some(r=>r.employeeId===detailEmp.id&&r.hasPdf)?" and signed PDFs":""}</p>
              {BUCKETS.map(b => {
                const { used, total } = bucketNums(detailEmp, b.key, requests);
                const v = b.key==="vacation" ? vacSummary(detailEmp, requests) : null;
                const rem   = +(total-used).toFixed(1), pct = total ? Math.min(Math.abs(used/total),1) : 0;
                const isNeg = rem<0;
                const isOpen = expandedBucket===b.key;
                const paused = b.key==="vacation"&&!isNeg&&accrualPaused(detailEmp.id,detailEmp,requests);
                const ineligible = b.key==="vacation" ? !vacEligible(detailEmp) : !othEligible(detailEmp);
                const usedReqs = approvedIn(detailEmp.id, b.key, requests).sort((a,c)=>new Date(a.from)-new Date(c.from));
                return (
                  <div key={b.key} style={{ borderRadius:11, border:`1px solid ${isOpen?b.color:isNeg?"#E74C3C":b.light}`, marginBottom:9, overflow:"hidden", boxShadow:isOpen?`0 4px 16px ${b.color}22`:"none" }}>
                    <div onClick={()=>setExpandedBucket(isOpen?null:b.key)} style={{ padding:"13px 15px", background:isNeg?"#FEECEC":b.bg, cursor:"pointer", userSelect:"none" }}>
                      <div style={{ display:"flex", justifyContent:"space-between", marginBottom:7, alignItems:"center" }}>
                        <div style={{ display:"flex", alignItems:"center", gap:8 }}>
                          <span style={{ fontWeight:700, fontSize:13, color:isNeg?"#C0392B":b.color }}>{b.label}</span>
                          {paused     && <span style={{ fontSize:9, fontWeight:700, background:"#FFF8E7", color:"#B76E00", padding:"2px 6px", borderRadius:4 }}>⏸ Accrual paused</span>}
                          {ineligible && <span style={{ fontSize:9, fontWeight:700, background:"#F3E8F7", color:"#009cbd", padding:"2px 6px", borderRadius:4 }}>Not yet eligible</span>}
                          {isNeg      && <span style={{ fontSize:9, fontWeight:700, background:"#FEECEC", color:"#C0392B", padding:"2px 6px", borderRadius:4 }}>⚠ Negative balance</span>}
                          {b.key==="floatHoliday" && <span style={{ fontSize:9, color:b.color, opacity:0.7 }}>Use by Dec 31</span>}
                        </div>
                        <div style={{ display:"flex", alignItems:"center", gap:8 }}>
                          <span style={{ fontSize:12, color:isNeg?"#C0392B":b.color, fontWeight:700 }}>{isNeg?"−":""}{fmt(Math.abs(rem))} days {isNeg?"owed":"left"}</span>
                          <span style={{ fontSize:12, color:b.color, opacity:0.5, transform:isOpen?"rotate(180deg)":"none", display:"inline-block" }}>▾</span>
                        </div>
                      </div>
                      <div style={{ height:7, background:"rgba(255,255,255,0.6)", borderRadius:99, overflow:"hidden", marginBottom:6 }}>
                        <div style={{ width:`${Math.min(pct*100,100)}%`, height:"100%", background:isNeg?"#E74C3C":b.color, borderRadius:99 }}/>
                      </div>
                      <div style={{ display:"flex", gap:16, flexWrap:"wrap" }}>
                        <span style={{ fontSize:11, color:isNeg?"#C0392B":b.color }}>Used: <b>{fmt(used)}d</b></span>
                        <span style={{ fontSize:11, color:isNeg?"#C0392B":b.color }}>Allotted: <b>{fmt(v ? v.regular : total)}d</b></span>
                        {v && v.carry>0 && <span style={{ fontSize:11, color:isNeg?"#C0392B":b.color }}>Rolled over: <b>{fmt(v.carry)}d</b></span>}
                        {usedReqs.length>0 && <span style={{ fontSize:11, color:b.color, opacity:0.7 }}>{usedReqs.length} request{usedReqs.length!==1?"s":""} · click to expand</span>}
                      </div>
                      {v && v.carry>0 && (
                        <div style={{ marginTop:8, padding:"7px 10px", background:"rgba(255,255,255,0.7)", borderRadius:7, fontSize:11, color:"#444", lineHeight:1.5 }}>
                          ↻ <b>{fmt(v.carry)} day{v.carry!==1?"s":""}</b> rolled over from {CUR_YEAR-1}, usable until <b>{fdUTC(v.deadline, true)}</b>.{" "}
                          {fmt(v.carryUsed)} used{v.expired
                            ? (v.carryForfeited>0 ? <>, <span style={{ color:"#C0392B", fontWeight:700 }}>{fmt(v.carryForfeited)} forfeited</span>.</> : ".")
                            : <>, <b>{fmt(v.carryLeft)} left</b> (used first for leave before the deadline).</>}
                        </div>
                      )}
                    </div>
                    {isOpen && (
                      <div style={{ background:"#fff", borderTop:`1px solid ${isNeg?"#F5C6C6":b.light}`, padding:"10px 15px" }}>
                        {usedReqs.length===0 ? (
                          <p style={{ margin:0, fontSize:12, color:"#bbb", textAlign:"center", padding:"8px 0" }}>No approved {b.label.toLowerCase()} on record</p>
                        ) : (
                          <div>
                            <p style={{ margin:"0 0 8px", fontSize:10, fontWeight:700, color:"#aaa", textTransform:"uppercase", letterSpacing:"0.06em" }}>Approved dates</p>
                            {usedReqs.map(r => (
                              <div key={r.id} style={{ display:"flex", alignItems:"center", justifyContent:"space-between", padding:"7px 10px", borderRadius:8, background:b.bg, marginBottom:5, border:`1px solid ${b.light}` }}>
                                <div style={{ display:"flex", alignItems:"center", gap:8 }}>
                                  <div style={{ width:6, height:6, borderRadius:"50%", background:b.color, flexShrink:0 }}/>
                                  <span style={{ fontSize:13, fontWeight:500, color:"#333" }}>{r.from===r.to?fd(r.from):`${fd(r.from)} – ${fd(r.to)}`}</span>
                                </div>
                                <div style={{ display:"flex", alignItems:"center", gap:8 }}>
                                  {pdfControls(r)}
                                  {editBtn(r)}
                                  <span style={{ fontSize:12, fontWeight:600, color:b.color, whiteSpace:"nowrap" }}>{fmt(r.days)} day{r.days!==1?"s":""}</span>
                                </div>
                              </div>
                            ))}
                            <div style={{ marginTop:8, paddingTop:8, borderTop:`1px solid ${b.light}`, display:"flex", justifyContent:"space-between" }}>
                              <span style={{ fontSize:11, color:"#aaa" }}>Total used</span>
                              <span style={{ fontSize:12, fontWeight:700, color:b.color }}>{fmt(usedReqs.reduce((s,r)=>s+r.days,0))} days</span>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* PDF IMPORT */}
          {modal==="pdf" && (
            <div style={{ background:"#fff", borderRadius:22, padding:28, width:500, maxHeight:"90vh", overflowY:"auto", boxShadow:"0 24px 80px rgba(0,0,0,0.25)" }}>
              <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:20 }}>
                <h2 style={{ margin:0, fontSize:20 }}>📄 Import PTO from PDF</h2>
                <button onClick={closeModal} style={{ background:"none", border:"none", fontSize:18, cursor:"pointer", color:"#aaa" }}>✕</button>
              </div>
              {!pdfResult && !pdfParsing && (
                <div onClick={()=>pdfDropRef.current.click()} style={{ border:"2px dashed #DDD9D0", borderRadius:14, padding:"34px 20px", textAlign:"center", cursor:"pointer", transition:"all 0.2s", background:"#f5fbfc", marginBottom:pdfError?12:0 }}
                  onMouseEnter={e=>{e.currentTarget.style.borderColor="#ffd000";e.currentTarget.style.background="#FFFDF7"}}
                  onMouseLeave={e=>{e.currentTarget.style.borderColor="#b8dde5";e.currentTarget.style.background="#f5fbfc"}}>
                  <p style={{ fontSize:42, margin:"0 0 10px" }}>📋</p>
                  <p style={{ margin:0, fontWeight:600, color:"#333", fontSize:14 }}>Drop a PTO request PDF here</p>
                  <p style={{ margin:"5px 0 0", fontSize:12, color:"#aaa" }}>or click to browse</p>
                  <input ref={pdfDropRef} type="file" accept="application/pdf" onChange={handlePdfInputChange} style={{ display:"none" }}/>
                </div>
              )}
              {pdfParsing && (
                <div style={{ padding:"44px 20px", textAlign:"center" }}>
                  <div style={{ width:44, height:44, border:"4px solid #F2F0EB", borderTop:"4px solid #ffd000", borderRadius:"50%", margin:"0 auto 14px", animation:"spin 0.8s linear infinite" }}/>
                  <p style={{ margin:0, fontWeight:600, color:"#444" }}>Reading PDF with AI…</p>
                </div>
              )}
              {pdfError && <div style={{ padding:"10px 13px", background:"#FEECEC", borderRadius:9, color:"#C0392B", fontSize:13, marginTop:12 }}>⚠️ {pdfError}</div>}
              {pdfResult && !pdfParsing && (() => {
                const emp = employees.find(e=>e.name===pdfResult.matchedEmployee) || employees.find(e=>e.name.toLowerCase().includes((pdfResult.employeeName||"").toLowerCase()));
                const b   = bk(pdfResult.bucket);
                const days = pdfResult.from&&pdfResult.to ? calcDays(pdfResult.from, pdfResult.to, pdfHalfFlags(pdfResult)) : 0;
                const confColor = pdfResult.confidence==="high"?"#009cbd":pdfResult.confidence==="medium"?"#B76E00":"#C0392B";
                const confBg    = pdfResult.confidence==="high"?"#E8F5EE":pdfResult.confidence==="medium"?"#FFF8E7":"#FEECEC";
                return (
                  <div>
                    <div style={{ display:"flex", alignItems:"center", gap:8, marginBottom:16 }}>
                      <div style={{ flex:1, height:1, background:"#dff2f6" }}/>
                      <span style={{ padding:"3px 12px", borderRadius:20, background:confBg, fontSize:11, fontWeight:700, color:confColor }}>{pdfResult.confidence==="high"?"✓ High confidence":"⚠ "+pdfResult.confidence+" confidence"}</span>
                      <div style={{ flex:1, height:1, background:"#dff2f6" }}/>
                    </div>
                    <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr", gap:9, marginBottom:12 }}>
                      <div style={{ gridColumn:"1/-1", padding:"13px 15px", background:"#f5fbfc", borderRadius:11, border:emp?"1px solid #E8F5EE":"1px solid #FEECEC" }}>
                        <p style={{ margin:0, fontSize:10, fontWeight:700, color:"#aaa", textTransform:"uppercase" }}>Employee</p>
                        <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginTop:6 }}>
                          <div style={{ display:"flex", alignItems:"center", gap:9 }}>
                            {emp && <div style={{ width:30, height:30, borderRadius:"50%", background:avC(emp.name), display:"flex", alignItems:"center", justifyContent:"center", color:"#fff", fontWeight:700, fontSize:11 }}>{ini(emp.name)}</div>}
                            <div>
                              <p style={{ margin:0, fontWeight:700, fontSize:14, color:"#111111" }}>{pdfResult.employeeName||"Unknown"}</p>
                              {emp && <p style={{ margin:0, fontSize:11, color:"#888", textTransform:"capitalize" }}>{emp.role} · {emp.department}</p>}
                            </div>
                          </div>
                          {emp ? <span style={{ padding:"3px 8px", background:"#E8F5EE", borderRadius:5, fontSize:11, fontWeight:600, color:"#009cbd" }}>✓ Matched</span>
                               : <span style={{ padding:"3px 8px", background:"#FEECEC", borderRadius:5, fontSize:11, fontWeight:600, color:"#C0392B" }}>⚠ Not found</span>}
                        </div>
                      </div>
                      <div style={{ padding:"12px 14px", background:b.bg, borderRadius:11, border:`1px solid ${b.light}` }}>
                        <p style={{ margin:0, fontSize:10, fontWeight:700, color:b.color, textTransform:"uppercase" }}>Leave Type</p>
                        <p style={{ margin:"5px 0 0", fontWeight:700, fontSize:15, color:b.color }}>{b.label}</p>
                      </div>
                      <div style={{ padding:"12px 14px", background:"#f0f8fa", borderRadius:11, border:"1px solid #ECEAE5" }}>
                        <p style={{ margin:0, fontSize:10, fontWeight:700, color:"#aaa", textTransform:"uppercase" }}>Duration</p>
                        <p style={{ margin:"5px 0 0", fontWeight:700, fontSize:15, color:"#111111" }}>{days} day{days!==1?"s":""}</p>
                      </div>
                      <div style={{ gridColumn:"1/-1", padding:"12px 14px", background:"#f0f8fa", borderRadius:11, border:"1px solid #ECEAE5" }}>
                        <p style={{ margin:0, fontSize:10, fontWeight:700, color:"#aaa", textTransform:"uppercase" }}>Date Range</p>
                        <p style={{ margin:"5px 0 0", fontWeight:600, fontSize:14, color:"#111111" }}>{pdfResult.from?fd(pdfResult.from):"?"}{pdfResult.from!==pdfResult.to?` → ${pdfResult.to?fd(pdfResult.to):"?"}`:""}</p>
                      </div>
                      {pdfResult.note && <div style={{ gridColumn:"1/-1", padding:"12px 14px", background:"#f0f8fa", borderRadius:11, border:"1px solid #ECEAE5" }}><p style={{ margin:0, fontSize:10, fontWeight:700, color:"#aaa", textTransform:"uppercase" }}>Note</p><p style={{ margin:"4px 0 0", fontSize:13, color:"#555", fontStyle:"italic" }}>"{pdfResult.note}"</p></div>}
                    </div>
                    {pdfResult.warnings?.length>0 && <div style={{ padding:"9px 12px", background:"#FFF8E7", borderRadius:9, marginBottom:12, border:"1px solid #FDECC8" }}>{pdfResult.warnings.map((w,i)=><p key={i} style={{ margin:i>0?"3px 0 0":0, fontSize:12, color:"#B76E00" }}>⚠ {w}</p>)}</div>}
                    <div style={{ display:"flex", gap:9 }}>
                      <button onClick={()=>{setPdfResult(null);setPdfError("");}} style={{ flex:1, padding:"10px", background:"#e5f5fa", border:"none", borderRadius:9, color:"#006d82", fontWeight:600, fontSize:13, cursor:"pointer", fontFamily:"inherit" }}>← Try Another</button>
                      <button onClick={confirmPdfRequest} disabled={!emp||!pdfResult.from||!pdfResult.to||saving}
                        style={{ flex:2, padding:"10px", background:emp&&pdfResult.from&&pdfResult.to?"linear-gradient(135deg,#009cbd,#007a9a)":"#b8dde5", border:"none", borderRadius:9, color:"#fff", fontWeight:700, fontSize:13, cursor:emp?"pointer":"not-allowed", fontFamily:"inherit" }}>
                        {saving ? "Saving…" : "✓ Add to Dashboard"}
                      </button>
                    </div>
                  </div>
                );
              })()}
            </div>
          )}

          {/* CHANGE / DELETE A REQUEST */}
          {modal==="editReq" && editReq && (() => {
            const e = editReq, r = e.r, one = e.from===e.to, ok = e.from && e.to && e.from<=e.to;
            const newDays = ok ? calcDays(e.from, e.to, e) : 0, diff = r.days - newDays;
            const set = p => setEditReq(x => ({ ...x, ...p }));
            return (
              <div style={{ background:"#fff", borderRadius:20, padding:28, width:420, maxHeight:"90vh", overflowY:"auto", boxShadow:"0 20px 60px rgba(0,0,0,0.2)" }}>
                <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:6 }}>
                  <h2 style={{ margin:0, fontSize:20 }}>Change Request</h2>
                  <button onClick={closeEditReq} style={{ background:"none", border:"none", fontSize:18, cursor:"pointer", color:"#aaa" }}>✕</button>
                </div>
                <p style={{ margin:"0 0 16px", fontSize:13, color:"#777" }}>
                  <b style={{ color:"#333" }}>{r.employeeName}</b> · {bk(r.bucket).label} · {r.status}<br/>
                  Now: {r.from===r.to?fd(r.from):`${fd(r.from)} – ${fd(r.to)}`}, {fmt(r.days)} day{r.days!==1?"s":""}
                </p>
                <div style={{ display:"flex", gap:10 }}>
                  <div style={{ flex:1, marginBottom:13 }}><label style={LS}>From</label><input type="date" value={e.from} onChange={ev=>set({ from:ev.target.value })} style={IS}/></div>
                  <div style={{ flex:1, marginBottom:13 }}><label style={LS}>To</label><input type="date" value={e.to} onChange={ev=>set({ to:ev.target.value })} style={IS}/></div>
                </div>
                {ok && (one
                  ? <div style={{ marginBottom:13 }}><label style={LS}>Day length</label><select value={e.part} onChange={ev=>set({ part:ev.target.value })} style={IS}><option value="full">Full day</option><option value="am">Half day – morning off</option><option value="pm">Half day – afternoon off</option></select></div>
                  : <div style={{ display:"flex", gap:16, marginBottom:13, fontSize:12, color:"#555", flexWrap:"wrap" }}>
                      <label style={{ display:"flex", alignItems:"center", gap:5 }}><input type="checkbox" checked={e.halfFirst} onChange={ev=>set({ halfFirst:ev.target.checked })}/>First day is a half day</label>
                      <label style={{ display:"flex", alignItems:"center", gap:5 }}><input type="checkbox" checked={e.halfLast}  onChange={ev=>set({ halfLast:ev.target.checked })}/>Last day is a half day</label>
                    </div>)}
                {ok && <div style={{ padding:"9px 13px", background:"#e4f4f8", borderRadius:9, marginBottom:13, fontSize:13, color:"#555" }}>
                  📅 {fmt(newDays)} day(s) (Mon–Fri only){diff>0 ? <> · <b style={{ color:"#006d82" }}>{fmt(diff)} day{diff!==1?"s":""} given back</b></> : diff<0 ? <> · <b style={{ color:"#B76E00" }}>{fmt(-diff)} more day{diff!==-1?"s":""}</b></> : null}
                </div>}
                {r.hasPdf && <p style={{ margin:"0 0 13px", fontSize:11, color:"#999" }}>The signed PDF stays attached.{isAdmin ? " To attach the updated form, use ↻ next to View PDF." : ""}</p>}
                {reqError && <div style={{ padding:"9px 13px", background:"#FEECEC", borderRadius:9, marginBottom:13, fontSize:13, color:"#C0392B" }}>⚠️ {reqError}</div>}
                <button onClick={saveEditReq} disabled={saving||!ok} style={{ width:"100%", padding:"11px", background:saving||!ok?"#b8dde5":"#009cbd", border:"none", borderRadius:10, color:"#fff", fontWeight:700, fontSize:14, cursor:saving||!ok?"default":"pointer", fontFamily:"inherit" }}>{saving?"Saving…":"Save Changes"}</button>
                {isAdmin && (!delConfirm
                  ? <button onClick={()=>setDelConfirm(true)} disabled={saving} style={{ width:"100%", marginTop:10, padding:"9px", background:"#fff", border:"1px solid #F5C6C6", borderRadius:10, color:"#C0392B", fontWeight:600, fontSize:13, cursor:"pointer", fontFamily:"inherit" }}>🗑 Delete this request</button>
                  : <div style={{ marginTop:10, padding:"12px", background:"#FEECEC", borderRadius:10, fontSize:13, color:"#C0392B" }}>
                      Delete this request? All {fmt(r.days)} day{r.days!==1?"s":""} go back to {r.employeeName}. This can't be undone.
                      <div style={{ display:"flex", gap:8, marginTop:10 }}>
                        <button onClick={()=>setDelConfirm(false)} style={{ flex:1, padding:"8px", background:"#fff", border:"1px solid #ddd", borderRadius:8, cursor:"pointer", fontFamily:"inherit" }}>Cancel</button>
                        <button onClick={deleteReq} disabled={saving} style={{ flex:1, padding:"8px", background:"#C0392B", border:"none", borderRadius:8, color:"#fff", fontWeight:700, cursor:"pointer", fontFamily:"inherit" }}>{saving?"Deleting…":"Yes, delete"}</button>
                      </div>
                    </div>)}
              </div>
            );
          })()}

          {/* NEW REQUEST */}
          {modal==="request" && (
            <div style={{ background:"#fff", borderRadius:20, padding:28, width:400, boxShadow:"0 20px 60px rgba(0,0,0,0.2)" }}>
              <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:20 }}>
                <h2 style={{ margin:0, fontSize:20 }}>New PTO Request</h2>
                <button onClick={closeModal} style={{ background:"none", border:"none", fontSize:18, cursor:"pointer", color:"#aaa" }}>✕</button>
              </div>
              {[
                {l:"Employee",   el:<select value={nReq.employeeId} onChange={e=>setNReq(p=>({...p,employeeId:e.target.value}))} style={IS}><option value="">Select…</option>{employees.filter(e=>e.active!==false).map(e=><option key={e.id} value={e.id}>{e.name}</option>)}</select>},
                {l:"Leave Type", el:<select value={nReq.bucket} onChange={e=>setNReq(p=>({...p,bucket:e.target.value}))} style={IS}>{BUCKETS.map(b=><option key={b.key} value={b.key}>{b.label}</option>)}</select>},
                {l:"From",       el:<input type="date" value={nReq.from} onChange={e=>setNReq(p=>({...p,from:e.target.value}))} style={IS}/>},
                {l:"To",         el:<input type="date" value={nReq.to}   onChange={e=>setNReq(p=>({...p,to:e.target.value}))}   style={IS}/>},
                {l:"Note",       el:<input type="text" placeholder="Optional note…" value={nReq.note} onChange={e=>setNReq(p=>({...p,note:e.target.value}))} style={IS}/>},
              ].map(({l,el})=><div key={l} style={{ marginBottom:13 }}><label style={LS}>{l}</label>{el}</div>)}
              {nReq.from&&nReq.to&&nReq.from<=nReq.to && (nReq.from===nReq.to
                ? <div style={{ marginBottom:13 }}><label style={LS}>Day length</label><select value={nReq.part} onChange={e=>setNReq(p=>({...p,part:e.target.value}))} style={IS}><option value="full">Full day</option><option value="am">Half day – morning off</option><option value="pm">Half day – afternoon off</option></select></div>
                : <div style={{ display:"flex", gap:16, marginBottom:13, fontSize:12, color:"#555", flexWrap:"wrap" }}>
                    <label style={{ display:"flex", alignItems:"center", gap:5 }}><input type="checkbox" checked={nReq.halfFirst} onChange={e=>setNReq(p=>({...p,halfFirst:e.target.checked}))}/>First day is a half day</label>
                    <label style={{ display:"flex", alignItems:"center", gap:5 }}><input type="checkbox" checked={nReq.halfLast}  onChange={e=>setNReq(p=>({...p,halfLast:e.target.checked}))}/>Last day is a half day</label>
                  </div>)}
              {nReq.from&&nReq.to&&nReq.from<=nReq.to && <div style={{ padding:"9px 13px", background:"#e4f4f8", borderRadius:9, marginBottom:13, fontSize:13, color:"#555" }}>📅 {fmt(calcDays(nReq.from,nReq.to,nReq))} day(s) requested (Mon–Fri only)</div>}
              {reqError && <div style={{ padding:"9px 13px", background:"#FEECEC", borderRadius:9, marginBottom:13, fontSize:13, color:"#C0392B" }}>⚠️ {reqError}</div>}
              <button onClick={submitReq} disabled={saving} style={{ width:"100%", padding:"11px", background:saving?"#b8dde5":"#009cbd", border:"none", borderRadius:10, color:"#fff", fontWeight:700, fontSize:14, cursor:saving?"default":"pointer", fontFamily:"inherit" }}>{saving?"Submitting…":"Submit Request"}</button>
            </div>
          )}

          {/* ADD EMPLOYEE */}
          {modal==="addEmp" && isAdmin && (
            <div style={{ background:"#fff", borderRadius:20, padding:28, width:520, maxHeight:"90vh", overflowY:"auto", boxShadow:"0 20px 60px rgba(0,0,0,0.2)" }}>
              <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:20 }}>
                <h2 style={{ margin:0, fontSize:20 }}>Add Employee</h2>
                <button onClick={closeModal} style={{ background:"none", border:"none", fontSize:18, cursor:"pointer", color:"#aaa" }}>✕</button>
              </div>
              <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr", gap:12, marginBottom:18 }}>
                {[
                  {l:"Full Name",   el:<input type="text"  placeholder="Jane Smith"         value={nEmp.name}       onChange={e=>setNEmp(p=>({...p,name:e.target.value}))}       style={IS}/>},
                  {l:"Work Email",  el:<input type="email" placeholder="jane@illuminate.net" value={nEmp.email}      onChange={e=>setNEmp(p=>({...p,email:e.target.value}))}      style={IS}/>},
                  {l:"Role",        el:<select value={nEmp.role} onChange={e=>setNEmp(p=>({...p,role:e.target.value}))} style={IS}><option value="employee">Employee</option><option value="manager">Manager</option><option value="admin">Admin</option></select>},
                  {l:"Team",        el:<select value={nEmp.department} onChange={e=>setNEmp(p=>({...p,department:e.target.value}))} style={IS}>{TEAMS.filter(d=>d!=="All").map(d=><option key={d}>{d}</option>)}</select>},
                  {l:"Start Date",  el:<input type="date" value={nEmp.startDate} onChange={e=>setNEmp(p=>({...p,startDate:e.target.value}))} style={IS}/>},
                  {l:"Accrual Rate (hrs/period)", el:<input type="number" step="0.01" value={nEmp.accrualRate} onChange={e=>setNEmp(p=>({...p,accrualRate:+e.target.value}))} style={IS}/>},
                ].map(({l,el})=><div key={l}><label style={LS}>{l}</label>{el}</div>)}
              </div>
              <p style={{ margin:"0 0 10px", fontSize:11, fontWeight:700, color:"#888", textTransform:"uppercase", letterSpacing:"0.06em" }}>Annual PTO Totals</p>
              <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr", gap:9, marginBottom:20 }}>
                {BUCKETS.map(b => (
                  <div key={b.key} style={{ padding:"11px 13px", background:b.bg, borderRadius:10, border:`1px solid ${b.light}` }}>
                    <label style={{ ...LS, color:b.color }}>{b.label}</label>
                    <input type="number" min="0" step="0.5" value={nEmp[b.key]?.total||0} onChange={e=>setNEmp(p=>({...p,[b.key]:{total:+e.target.value}}))} style={{ ...IS, background:"rgba(255,255,255,0.7)", border:`1px solid ${b.light}` }}/>
                  </div>
                ))}
              </div>
              <button onClick={submitEmp} disabled={saving} style={{ width:"100%", padding:"11px", background:saving?"#b8dde5":"#009cbd", border:"none", borderRadius:10, color:"#fff", fontWeight:700, fontSize:14, cursor:saving?"default":"pointer", fontFamily:"inherit" }}>{saving?"Adding…":"Add Employee"}</button>
            </div>
          )}

          {/* EDIT EMPLOYEE */}
          {modal==="editEmp" && isAdmin && editForm && (
            <div style={{ background:"#fff", borderRadius:20, padding:28, width:520, maxHeight:"90vh", overflowY:"auto", boxShadow:"0 20px 60px rgba(0,0,0,0.2)" }}>
              <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:20 }}>
                <div style={{ display:"flex", alignItems:"center", gap:10 }}>
                  <div style={{ width:36, height:36, borderRadius:"50%", background:avC(editEmp.name), display:"flex", alignItems:"center", justifyContent:"center", color:"#fff", fontWeight:700, fontSize:12 }}>{ini(editEmp.name)}</div>
                  <h2 style={{ margin:0, fontSize:18 }}>Edit Employee</h2>
                </div>
                <button onClick={closeModal} style={{ background:"none", border:"none", fontSize:18, cursor:"pointer", color:"#aaa" }}>✕</button>
              </div>
              <div style={{ display:"grid", gridTemplateColumns:"1fr 1fr", gap:12, marginBottom:20 }}>
                {[
                  { l:"Full Name",                  el:<input type="text"   value={editForm.name}        onChange={e=>setEditForm(p=>({...p,name:e.target.value}))}        style={IS}/> },
                  { l:"Work Email",                 el:<input type="email"  value={editForm.email}       onChange={e=>setEditForm(p=>({...p,email:e.target.value}))}       style={IS}/> },
                  { l:"Role",                       el:<select value={editForm.role} onChange={e=>setEditForm(p=>({...p,role:e.target.value}))} style={IS}><option value="employee">Employee</option><option value="manager">Manager</option><option value="admin">Admin</option></select> },
                  { l:"Team",                       el:<select value={editForm.department} onChange={e=>setEditForm(p=>({...p,department:e.target.value}))} style={IS}>{TEAMS.filter(d=>d!=="All").map(d=><option key={d}>{d}</option>)}</select> },
                  { l:"Hire Date",                  el:<input type="date"   value={editForm.startDate}   onChange={e=>setEditForm(p=>({...p,startDate:e.target.value}))}   style={IS}/> },
                  { l:"Accrual Rate (hrs/period)",  el:<input type="number" step="0.01" value={editForm.accrualRate} onChange={e=>setEditForm(p=>({...p,accrualRate:+e.target.value}))} style={IS}/> },
                ].map(({l,el})=><div key={l}><label style={LS}>{l}</label>{el}</div>)}
              </div>
              {editEmp && user?.email!==editEmp.email && (
                <div style={{ marginBottom:14, padding:"10px 12px", background:"#f6f6f6", borderRadius:9, fontSize:12, color:"#555" }}>
                  {editEmp.active===false
                    ? <>Terminated{editEmp.endDate?` on ${fdUTC(editEmp.endDate)}`:""}. <button onClick={()=>setEmpStatus(editEmp,true)} disabled={saving} style={{ marginLeft:6, border:"1px solid #ccc", background:"#fff", borderRadius:6, padding:"3px 9px", cursor:"pointer", fontSize:12 }}>Reactivate</button></>
                    : confirmLeave
                      ? <div>
                          Terminate <b>{editEmp.name}</b>? They move to the <b>Terminated</b> list, can no longer sign in, and drop out of active totals. All history is kept.
                          <div style={{ display:"flex", alignItems:"center", gap:8, marginTop:8, flexWrap:"wrap" }}>
                            <label style={{ fontSize:11, fontWeight:600, color:"#888" }}>Termination date</label>
                            <input type="date" value={termDate||todayISO()} onChange={e=>setTermDate(e.target.value)} style={{ ...IS, width:160, padding:"5px 9px" }}/>
                            <button onClick={()=>setEmpStatus(editEmp,false,termDate||todayISO())} disabled={saving} style={{ border:"none", background:"#C0392B", color:"#fff", borderRadius:6, padding:"6px 11px", cursor:"pointer", fontSize:12, fontWeight:600 }}>Yes, terminate</button>
                            <button onClick={()=>{ setConfirmLeave(false); setTermDate(""); }} style={{ border:"1px solid #ccc", background:"#fff", borderRadius:6, padding:"6px 11px", cursor:"pointer", fontSize:12 }}>Cancel</button>
                          </div>
                        </div>
                      : <button onClick={()=>setConfirmLeave(true)} style={{ border:"1px solid #e3b5b0", color:"#C0392B", background:"#fff", borderRadius:6, padding:"4px 10px", cursor:"pointer", fontSize:12 }}>Terminate employee…</button>}
                </div>
              )}
              <button onClick={submitEditEmp} disabled={saving} style={{ width:"100%", padding:"11px", background:saving?"#b8dde5":"#009cbd", border:"none", borderRadius:10, color:"#fff", fontWeight:700, fontSize:14, cursor:saving?"default":"pointer", fontFamily:"inherit" }}>
                {saving ? "Saving…" : "Save Changes"}
              </button>
            </div>
          )}

          {/* YEAR-END ROLLOVER (admin) */}
          {modal==="rollover" && isAdmin && (
            <div style={{ background:"#fff", borderRadius:20, padding:28, width:720, maxHeight:"90vh", overflowY:"auto", boxShadow:"0 20px 60px rgba(0,0,0,0.2)" }}>
              <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:14 }}>
                <h2 style={{ margin:0, fontSize:20 }}>🔁 Year-End Vacation Rollover</h2>
                <button onClick={closeModal} style={{ background:"none", border:"none", fontSize:18, cursor:"pointer", color:"#aaa" }}>✕</button>
              </div>
              <div style={{ padding:"10px 13px", background:"#E3EEF7", borderRadius:9, fontSize:12, color:"#244", lineHeight:1.6, marginBottom:14 }}>
                Each active employee keeps up to <b>5</b> unused vacation days. They are added to next year and must be used by <b>March 31</b>, or they are forfeited.
                Negative balances roll over as 0. Run this after the year ends and pending requests are decided. Running it again recalculates and replaces the saved numbers.
              </div>
              <div style={{ display:"flex", gap:8, alignItems:"center", marginBottom:14 }}>
                <label style={{ fontSize:12, fontWeight:600, color:"#555" }}>Year that ended</label>
                <input type="number" value={rollYear} onChange={e=>{ setRollYear(+e.target.value); setRollPreview(null); setRollDone(""); }} style={{ ...IS, width:100 }}/>
                <span style={{ fontSize:12, color:"#888" }}>→ rolls into {rollYear+1}</span>
                <button onClick={previewRollover} disabled={saving} style={{ marginLeft:"auto", padding:"8px 16px", background:"#e5f5fa", border:"1px solid #b8dde5", color:"#006d82", borderRadius:9, cursor:"pointer", fontSize:12, fontWeight:600, fontFamily:"inherit" }}>{saving&&!rollPreview?"Loading…":"Preview"}</button>
              </div>
              {rollError && <div style={{ padding:"9px 12px", background:"#FEECEC", borderRadius:8, color:"#C0392B", fontSize:12, marginBottom:12 }}>{rollError}</div>}
              {rollDone  && <div style={{ padding:"9px 12px", background:"#E8F5EE", borderRadius:8, color:"#006d82", fontSize:12, marginBottom:12 }}>✓ {rollDone}</div>}
              {rollPreview && (
                <>
                  {rollPreview.rows.some(r=>r.pending>0) && (
                    <div style={{ padding:"9px 12px", background:"#FFF8E7", borderRadius:8, color:"#8a5a00", fontSize:12, marginBottom:12 }}>
                      ⚠ Some people still have <b>pending</b> {rollPreview.fromYear} vacation requests. Only approved days count, so decide those first, then preview again.
                    </div>
                  )}
                  <table style={{ width:"100%", borderCollapse:"collapse", fontSize:12, marginBottom:14 }}>
                    <thead><tr style={{ background:"#f5fbfc" }}>
                      {["Employee",`${rollPreview.fromYear} Allotted`,"Rolled In (kept)","Used","Remaining",`Rolls into ${rollPreview.toYear}`,"Pending"].map(h=>(
                        <th key={h} style={{ padding:"7px 9px", textAlign:"left", fontSize:10, fontWeight:700, color:"#888", textTransform:"uppercase" }}>{h}</th>
                      ))}
                    </tr></thead>
                    <tbody>
                      {rollPreview.rows.map(r=>(
                        <tr key={r.id} style={{ borderTop:"1px solid #F2F0EB" }}>
                          <td style={{ padding:"7px 9px", fontWeight:600 }}>{r.name}</td>
                          <td style={{ padding:"7px 9px" }}>{fmt(r.regular)}</td>
                          <td style={{ padding:"7px 9px" }}>{r.carryIn ? `${fmt(r.carryKept)} of ${fmt(r.carryIn)}` : "—"}</td>
                          <td style={{ padding:"7px 9px" }}>{fmt(r.used)}</td>
                          <td style={{ padding:"7px 9px", color:r.remaining<0?"#C0392B":"#333" }}>{fmt(+r.remaining.toFixed(1))}</td>
                          <td style={{ padding:"7px 9px", fontWeight:700, color:"#006d82" }}>{fmt(r.carryOut)}</td>
                          <td style={{ padding:"7px 9px", color:r.pending?"#B76E00":"#ccc" }}>{r.pending||"—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <button onClick={applyRollover} disabled={saving} style={{ width:"100%", padding:"11px", background:saving?"#b8dde5":"#009cbd", border:"none", borderRadius:10, color:"#fff", fontWeight:700, fontSize:14, cursor:saving?"default":"pointer", fontFamily:"inherit" }}>
                    {saving ? "Saving…" : `Save rollover into ${rollPreview.toYear} (use by ${fdUTC(rollPreview.deadline)})`}
                  </button>
                </>
              )}
            </div>
          )}

          {/* BULK IMPORT */}
          {modal==="import" && isAdmin && (
            <div style={{ background:"#fff", borderRadius:20, padding:28, width:560, maxHeight:"90vh", overflowY:"auto", boxShadow:"0 20px 60px rgba(0,0,0,0.2)" }}>
              <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", marginBottom:20 }}>
                <h2 style={{ margin:0, fontSize:20 }}>Bulk Import via Excel</h2>
                <button onClick={closeModal} style={{ background:"none", border:"none", fontSize:18, cursor:"pointer", color:"#aaa" }}>✕</button>
              </div>
              <div style={{ display:"flex", flexWrap:"wrap", gap:5, marginBottom:14 }}>
                {["Name","Email","Role","Department","Start Date","Accrual Rate","Vacation Total","Sick Total","Personal Total","Float Holiday Total"].map(c=>(
                  <span key={c} style={{ padding:"3px 8px", background:"#e4f4f8", borderRadius:5, fontSize:11, fontWeight:500, color:"#555" }}>{c}</span>
                ))}
              </div>
              <div onClick={()=>fileRef.current.click()} style={{ border:"2px dashed #DDD9D0", borderRadius:12, padding:"24px 20px", textAlign:"center", cursor:"pointer", transition:"all 0.2s", marginBottom:12, background:"#f5fbfc" }}
                onMouseEnter={e=>{e.currentTarget.style.borderColor="#ffd000";e.currentTarget.style.background="#FFFDF7"}}
                onMouseLeave={e=>{e.currentTarget.style.borderColor="#b8dde5";e.currentTarget.style.background="#f5fbfc"}}>
                <p style={{ fontSize:28, margin:"0 0 7px" }}>📊</p>
                <p style={{ margin:0, fontWeight:600, color:"#444", fontSize:14 }}>Click to upload Excel file</p>
                <input ref={fileRef} type="file" accept=".xlsx,.xls" onChange={handleXlsxFile} style={{ display:"none" }}/>
              </div>
              {importErr && <div style={{ padding:"9px 13px", background:"#FEECEC", borderRadius:8, color:"#C0392B", fontSize:12, marginBottom:12 }}>⚠️ {importErr}</div>}
              {importRows.length>0 && (
                <>
                  <p style={{ margin:"0 0 8px", fontSize:12, fontWeight:600, color:"#555" }}>{importRows.length} employee{importRows.length!==1?"s":""} ready:</p>
                  <div style={{ maxHeight:180, overflowY:"auto", border:"1px solid #ECEAE5", borderRadius:9, background:"#f5fbfc", marginBottom:13 }}>
                    <table style={{ width:"100%", borderCollapse:"collapse", fontSize:12 }}>
                      <thead><tr style={{ background:"#e4f4f8", position:"sticky", top:0 }}>
                        {["Name","Role","Team","Vac","Sick","Pers","Float"].map(h=><th key={h} style={{ padding:"6px 10px", textAlign:"left", fontSize:10, fontWeight:700, color:"#888", textTransform:"uppercase" }}>{h}</th>)}
                      </tr></thead>
                      <tbody>{importRows.map((r,i)=>(
                        <tr key={i} style={{ borderTop:"1px solid #F0EDE8" }}>
                          <td style={{ padding:"6px 10px", fontWeight:500 }}>{r.name}</td>
                          <td style={{ padding:"6px 10px", color:"#666", textTransform:"capitalize" }}>{r.role}</td>
                          <td style={{ padding:"6px 10px", color:"#666" }}>{r.department}</td>
                          {BUCKETS.map(b=><td key={b.key} style={{ padding:"6px 10px", color:b.color, fontWeight:600 }}>{r[b.key]?.total}d</td>)}
                        </tr>
                      ))}</tbody>
                    </table>
                  </div>
                  <button onClick={confirmImport} disabled={saving} style={{ width:"100%", padding:"11px", background:saving?"#b8dde5":"#009cbd", border:"none", borderRadius:10, color:"#fff", fontWeight:700, fontSize:14, cursor:saving?"default":"pointer", fontFamily:"inherit" }}>{saving?"Importing…":`✓ Import ${importRows.length} Employee${importRows.length!==1?"s":""}`}</button>
                </>
              )}
            </div>
          )}

        </div>
      )}
    </div>
  );
}
