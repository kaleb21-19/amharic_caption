-- Amharic Captions for DaVinci Resolve, for the edit that is open in DaVinci.
-- (Workspace > Scripts > Amharic Captions; installed by the Studio's
-- «Caption my DaVinci edit», app/studio_dvlink.js.)
--
-- One click here: the open timeline's sound and its own file (.drt) go into the
-- Studio's folder. The Studio makes the captions, the editor checks the words,
-- and this script, still running, brings them back in a COPY of the timeline.
-- The editor's timeline is never changed and nothing is ever deleted but what
-- this script itself put in and found wrong.
--
-- The free DaVinci 21.1 / 21.1.2 leaves a script no io, no os.execute, no dofile
-- and only one running script: files are read and written with fusion:OpenFile.
-- A message is a small text file of "key<TAB>value" lines that ends in "end".
local DATA = nil   -- set by the Studio: a function that gives { dir, wait }

local R = resolve or (Resolve and Resolve()) or (bmd and bmd.scriptapp and bmd.scriptapp("Resolve"))
local FU = fusion or fu or app
local ok, D = pcall(function() return DATA() end)
if not ok or type(D) ~= "table" or not R or not FU then
  print("Amharic Captions: open Amharic Captions Studio and press «Caption my DaVinci edit» first.")
  return
end
local DIR = D.dir
local PRESET = "Amharic Captions temporary"

local function read(name)
  local h = FU:OpenFile(DIR .. name, 1)
  if not h then return nil end
  local t = {}
  while true do
    local l = h:ReadLine()
    if not l then break end
    local k, v = l:gsub("[\r\n]+$", ""):match("^([^\t]+)\t?(.*)$")
    if k then t[k] = v end
  end
  pcall(function() h:Close() end)
  return t["end"] and t or nil                    -- half written: not there yet
end
local function write(name, t)
  local h = FU:OpenFile(DIR .. name, 2)
  if not h then return false end
  local o = {}
  for k, v in pairs(t) do o[#o + 1] = k .. "\t" .. tostring(v):gsub("[\r\n\t]", " ") end
  o[#o + 1] = "end\t1"
  h:WriteLine(table.concat(o, "\n"))
  pcall(function() h:Close() end)
  return true
end
local function try(f) local good, v = pcall(f); if good then return v end end

local function project() return try(function() return R:GetProjectManager():GetCurrentProject() end) end
local function uid(t) return try(function() return t:GetUniqueId() end) or ("name:" .. tostring(t:GetName())) end
local function byId(pj, id)
  for i = 1, pj:GetTimelineCount() do
    local t = pj:GetTimelineByIndex(i)
    if t and uid(t) == id then return t end
  end
end
-- what the edit is: every picture and sound piece, its place and its part of the file
local function pieces(t)
  local out, h = {}, 7
  for _, kind in ipairs({ "video", "audio" }) do
    for n = 1, t:GetTrackCount(kind) do
      for _, c in ipairs(t:GetItemListInTrack(kind, n) or {}) do
        local m = try(function() return c:GetMediaPoolItem():GetUniqueId() end) or ""
        local p = { kind = kind, a = c:GetStart(), b = c:GetEnd(), m = m }
        local s = kind .. n .. ":" .. p.a .. ":" .. p.b .. ":" .. tostring(try(function() return c:GetLeftOffset() end)) .. ":" .. m
        for i = 1, #s do h = (h * 31 + s:byte(i)) % 2147483647 end
        out[#out + 1] = p
      end
    end
  end
  return out, tostring(h)
end
local function info(pj, t)
  return { id = uid(t), name = t:GetName(), project = pj:GetName(), fps = t:GetSetting("timelineFrameRate"),
    start = t:GetStartFrame(), stop = t:GetEndFrame(), w = t:GetSetting("timelineResolutionWidth"), h = t:GetSetting("timelineResolutionHeight"), tc = t:GetStartTimecode() }
end
local function exportTo(t, name)
  local pj = project()
  try(function() if uid(pj:GetCurrentTimeline()) ~= uid(t) then pj:SetCurrentTimeline(t) end end)
  return try(function() return t:Export(DIR .. name, R.EXPORT_DRT, R.EXPORT_NONE) end)
end

-- the timeline's sound as one file; page, playhead, In / Out and the render
-- settings go back to what they were
local function sound(pj, t)
  local page, tc = try(function() return R:GetCurrentPage() end), try(function() return t:GetCurrentTimecode() end)
  local marks = try(function() return t:GetMarkInOut() end)
  try(function() pj:DeleteRenderPreset(PRESET) end)
  local kept = try(function() return pj:SaveAsNewRenderPreset(PRESET) end)
  if marks and next(marks) then try(function() t:ClearMarkInOut() end) end
  local function back()
    if kept then try(function() pj:LoadRenderPreset(PRESET) end); try(function() pj:DeleteRenderPreset(PRESET) end) end
    -- the editor's page first: the Deliver page puts its own range over the marks
    if page then try(function() R:OpenPage(page) end); bmd.wait(0.5) end
    -- (one mark for picture and sound goes back as one: set one after the other,
    -- DaVinci 21.1 stretched the first to the end)
    local v, a = marks and marks.video, marks and marks.audio
    if v and a and v["in"] == a["in"] and v.out == a.out then marks = { all = v } end
    for k, m in pairs(marks or {}) do
      if type(m) == "table" and m["in"] and m.out then try(function() t:SetMarkInOut(m["in"], m.out, k) end) end
    end
    if tc then try(function() t:SetCurrentTimecode(tc) end) end
  end
  if not try(function() return pj:LoadRenderPreset("Audio Only") end) then
    try(function() pj:SetCurrentRenderFormatAndCodec("wav", "lpcm") end)
  end
  -- (it says false in 21.1.1 and still takes the folder and the name)
  try(function() pj:SetRenderSettings({ SelectAllFrames = true, TargetDir = DIR, CustomName = "sound", ExportVideo = false, ExportAudio = true }) end)
  local id = try(function() return pj:AddRenderJob() end)
  if not id or id == "" then back(); return nil, "render" end
  local file = ""
  for _, j in pairs(try(function() return pj:GetRenderJobList() end) or {}) do
    if type(j) == "table" and j.JobId == id then file = tostring(j.TargetDir or DIR):gsub("\\", "/"):gsub("/+$", "") .. "/" .. tostring(j.OutputFilename or "") end
  end
  local st = {}
  if try(function() return pj:StartRendering(id) end) then
    local last = -1
    repeat
      bmd.wait(0.2)
      st = try(function() return pj:GetRenderJobStatus(id) end) or {}
      local pct = math.floor(tonumber(st.CompletionPercentage) or 0)
      if pct ~= last then last = pct; write("progress.txt", { pct = pct }) end
    until not pj:IsRenderingInProgress()
    st = try(function() return pj:GetRenderJobStatus(id) end) or {}
  end
  try(function() pj:DeleteRenderJob(id) end)
  back()
  -- the words of the status are DaVinci's own language: the file itself decides
  if file == "" or not bmd.fileexists(file) or (tonumber(st.CompletionPercentage) or 0) < 100 then return nil, "render" end
  return file
end

local function send()
  local pj = project()
  if not pj then return write("sent.txt", { err = "project" }) end
  local t = pj:GetCurrentTimeline()
  if not t then return write("sent.txt", { err = "timeline" }) end
  local ps, sig = pieces(t)
  local n = 0
  for _, p in ipairs(ps) do if p.kind == "audio" then n = n + 1 end end
  if n == 0 then return write("sent.txt", { err = "nosound", name = t:GetName() }) end
  write("progress.txt", { pct = 0, name = t:GetName() })
  if not exportTo(t, "edit.drt") then return write("sent.txt", { err = "export", name = t:GetName() }) end
  local m = info(pj, t)
  local file, e = sound(pj, t)
  if not file then return write("sent.txt", { err = e, name = m.name }) end
  m.sig, m.sound = sig, file
  -- the sound pieces, 500 on a line (a line of a file has a limit): start-end-file
  local ids, k, row, rows = {}, 0, {}, 0
  local function flush() if #row > 0 then rows = rows + 1; m["cuts" .. rows] = table.concat(row, " "); row = {} end end
  for _, p in ipairs(ps) do
    if p.kind == "audio" then
      if not ids[p.m] then k = k + 1; ids[p.m] = k end
      row[#row + 1] = (p.a - m.start) .. "-" .. (p.b - m.start) .. "-" .. ids[p.m]
      if #row >= 500 then flush() end
    end
  end
  flush()
  write("sent.txt", m)
end

local function subtitles(t)
  local all = {}
  for n = 1, t:GetTrackCount("subtitle") do all[n] = t:GetItemListInTrack("subtitle", n) or {} end
  return all
end

-- the captioned copy: brought in, compared with the editor's timeline, opened.
-- Anything not as it must be: taken out again, and said.
local function put(j)
  local pj = project()
  if not pj then return { err = "project" } end
  local mp = pj:GetMediaPool()
  local src = byId(pj, j.id)
  if not src then return { err = "gone" } end
  local _, want = pieces(src)
  local names = {}
  for i = 1, pj:GetTimelineCount() do names[pj:GetTimelineByIndex(i):GetName()] = true end
  local name, k = j.name, 2
  while names[name] do name = j.name .. " " .. k; k = k + 1 end
  local t = try(function() return mp:ImportTimelineFromFile(DIR .. j.file, { timelineName = name }) end)
  if not t then return { err = "import" } end
  if t:GetName() ~= name then try(function() t:SetName(name) end) end
  try(function() pj:SetCurrentTimeline(t) end)
  local _, got = pieces(t)
  local n, first, last = 0, nil, nil
  local list = subtitles(t)[tonumber(j.track) or 1] or {}
  for _, c in ipairs(list) do
    n = n + 1
    local a = c:GetStart()
    if not first or a < first then first = a end
    if not last or a > last then last = a end
  end
  local bad = nil
  if got ~= want then bad = "edit"
  elseif n ~= tonumber(j.n) then bad = "count"
  elseif first ~= tonumber(j.first) or last ~= tonumber(j.last) then bad = "time" end
  if bad then
    try(function() pj:SetCurrentTimeline(src) end)
    try(function() mp:DeleteTimelines({ t }) end)
    return { err = "check", why = bad, n = n }
  end
  try(function() R:OpenPage("edit") end)
  try(function() R:GetProjectManager():SaveProject() end)
  return { ok = 1, n = n, id = uid(t), name = t:GetName() }
end

local function export(j)
  local pj = project()
  if not pj then return { err = "project" } end
  local t = byId(pj, j.id)
  if not t then return { err = "gone", project = pj:GetName() } end
  local _, sig = pieces(t)
  if not exportTo(t, j.file) then return { err = "export" } end
  local m = info(pj, t)
  m.sig, m.ok = sig, 1
  return m
end

local function job(n)
  local j = read("job" .. n .. ".txt")
  if not j then return false end
  local good, r = pcall(j.act == "put" and put or export, j)
  if not good then r = { err = "script", why = r } end
  write("done" .. n .. ".txt", r)
  return true
end

local n = 1
while read("done" .. n .. ".txt") do n = n + 1 end      -- what an earlier run has answered
write("hello.txt", { version = try(function() return R:GetVersionString() end) or "", product = try(function() return R:GetProductName() end) or "" })
if not read("sent.txt") or read("sent.txt").err then
  local good, e = pcall(send)
  if not good then write("sent.txt", { err = "script", why = e }) end
  if (read("sent.txt") or { err = 1 }).err then return end        -- said in the Studio; one more click tries again
end
-- stay for the captions. One script runs at a time in DaVinci: never longer
-- than it is needed (the Studio asks for one more click after that)
local quiet, beat = os.time(), 0
while os.time() - quiet < (tonumber(D.wait) or 1200) do
  if os.time() ~= beat then beat = os.time(); if not write("alive.txt", { at = beat }) then break end end
  if job(n) then n = n + 1; quiet = os.time() end
  if read("bye.txt") then break end
  if not try(function() return R:GetVersionString() end) then break end      -- DaVinci is closing
  bmd.wait(0.3)
end
write("alive.txt", { at = 0 })
