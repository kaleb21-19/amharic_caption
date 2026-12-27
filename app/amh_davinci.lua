-- Amharic Captions for DaVinci Resolve (Workspace > Scripts > Amharic Captions), 1.95.70.
-- Installed by Amharic Captions Studio, which writes the captions into DATA below.
-- The free DaVinci 21.1 took file and program calls away from scripts, 21.1.2
-- dofile / loadfile too: this file must hold all it needs and use none of them.
--
-- 1.95.102: the captions come in as PLAIN TEXT (DaVinci's own subtitles) with
-- a Studio edit, and with a video that is on no timeline yet. What follows is
-- for a timeline the editor cut in DaVinci, and for when that did not work:
-- Puts the captions, styled, as Text+ titles over the CURRENT timeline:
--  * they are built in their own timeline "Amharic Captions - <name>" (a copy
--    of yours, emptied: same size, frame rate and start), where inserting a
--    title can never push anything;
--  * that timeline goes on ONE new video track on top of yours, while every
--    one of your tracks is locked — your edit never moves; checked after;
--  * right-click it > "Decompose in Place" = every caption is its own Text+.
-- Each piece of each video on the timeline gets the captions of that part of
-- the file (cut, moved, reordered: still in sync). Speed changes are not followed.
-- 1.95.48: with a Studio edit the EDIT comes in first - its own timeline (an
-- FCPXML the Studio wrote: frame, cuts, speeds, face-follow, zooms) - and the
-- captions go at the edit's own seconds (sped-up parts too).
-- 1.95.70: those captions come in as ONE ready timeline file the Studio wrote
-- (60 in 0.6 s instead of 66 s: every playhead move costs DaVinci ~0.34 s).
-- Making them one by one stays for DaVinci before 21.1.1, for a timeline re-cut
-- in DaVinci, and for when the file is refused.
local DATA = nil   -- set by the Studio on every send: a function that gives the captions

local OLDFONT = "Noto Sans Ethiopic"      -- before 1.95.70: no digits, no Latin letters
local R = resolve or (Resolve and Resolve()) or (bmd and bmd.scriptapp and bmd.scriptapp("Resolve"))
local FU = fusion or fu or app
local D = nil
local function tx(am, en) return (D and D.lang == "en") and en or am end

-- the result as a MARKER (DaVinci free shows no script windows, and the
-- Console is closed when the script runs from the menu): on our captions
-- block when it worked, else a red one at the playhead; hover = the note.
-- + a small window where DaVinci allows one (Studio), + the Console.
local function say(lines, item)
  local msg = table.concat(lines, "\n")
  print("== Amharic Captions ==\n" .. msg)
  pcall(function()
    if item then
      item:AddMarker(0, "Green", "Amharic Captions", msg, 1)
      return
    end
    local pr = R:GetProjectManager():GetCurrentProject()
    local t = pr and pr:GetCurrentTimeline()
    if not t then return end
    local f = math.floor((tonumber(t:GetSetting("timelineFrameRate")) or 24) + 0.5)
    local h, m, s, fr = (t:GetCurrentTimecode() or ""):match("(%d+)%D(%d+)%D(%d+)%D(%d+)")
    local at = h and ((tonumber(h) * 3600 + tonumber(m) * 60 + tonumber(s)) * f + tonumber(fr) - t:GetStartFrame()) or 0
    if at < 0 then at = 0 end
    for i = 0, 10 do                       -- a frame with no marker yet
      if t:AddMarker(at + i, "Red", "Amharic Captions", msg, 1) then break end
    end
  end)
  -- 1.95.48: the free DaVinci answers a script window with a "You have reached
  -- a limitation ... Buy Now" advert (seen in DaVinci 21) - the window is for
  -- the Studio version only; the marker says it everywhere
  local studio = false
  pcall(function() studio = tostring(R:GetProductName() or ""):find("Studio") ~= nil end)
  if not studio then return end
  pcall(function()
    local ui = FU.UIManager
    local disp = bmd.UIDispatcher(ui)
    local win = disp:AddWindow({ ID = "AmhCaptions", WindowTitle = "Amharic Captions", Geometry = { 420, 300, 520, 240 } },
      ui:VGroup({ ui:Label({ ID = "Msg", Text = msg, WordWrap = true, Alignment = { AlignTop = true } }),
                  ui:HGroup({ Weight = 0, ui:HGap(0, 1), ui:Button({ ID = "OK", Text = "OK" }) }) }))
    function win.On.OK.Clicked(ev) disp:ExitLoop() end
    function win.On.AmhCaptions.Close(ev) disp:ExitLoop() end
    win:Show(); disp:RunLoop(); win:Hide()
  end)
end

local function norm(p) return string.lower((p or ""):gsub("\\", "/")) end
local function base(p) return norm(p):match("([^/]+)$") or "" end

-- ── the captions
local ok, err = pcall(function() D = DATA() end)
if not ok or type(D) ~= "table" then
  say({ "ካፕሽኖቹ አልተገኙም። በAmharic Captions Studio ውስጥ «Export» → «DaVinci» ይጫኑ፣ ከዚያ ይህን እንደገና ይምረጡ።",
        "No captions here yet. In Amharic Captions Studio press «Export» → «DaVinci», then choose this again.", "(" .. tostring(err or "") .. ")" })
  return
end
local proj = R:GetProjectManager():GetCurrentProject()
if not proj then say({ tx("መጀመሪያ በDaVinci ውስጥ አንድ Project ይክፈቱ (ወይም New Project)።", "First open a project in DaVinci (or New Project).") }); return end
local mp = proj:GetMediaPool()

-- An empty timeline at a camera's own frame rate. DaVinci refuses 23.976, 29.97
-- and 59.94 from SetSetting (measured in the free 21.1.1: false, and the timeline
-- stays at the project's rate, so a phone video lost frames), but a timeline file
-- may carry them: the Studio writes one for each rate beside the subtitles.
local function exactTimeline(name, w, h, fps, srt)
  local dir = srt and srt:match("^(.*/)")
  if not dir or not fps then return nil end
  local f = dir .. "rate-" .. math.floor(fps * 1000 + 0.5) .. ".fcpxml"
  local ok, t = pcall(function() return mp:ImportTimelineFromFile(f, { timelineName = name, importSourceClips = false }) end)
  if not ok or not t then return nil end
  pcall(function()
    if t:GetName() ~= name then t:SetName(name) end
    t:SetStartTimecode("01:00:00:00")
    t:SetSetting("useCustomSettings", "1")
    for k, v in pairs({ timelineResolutionWidth = w, timelineResolutionHeight = h, timelineOutputResolutionWidth = w, timelineOutputResolutionHeight = h }) do
      if tostring(t:GetSetting(k)) ~= tostring(v) then t:SetSetting(k, tostring(v)) end
    end
    proj:SetCurrentTimeline(t)
  end)
  if math.abs((tonumber(t:GetSetting("timelineFrameRate")) or 0) - fps) < 0.01 and tonumber(t:GetSetting("timelineResolutionWidth")) == tonumber(w)
    and tonumber(t:GetSetting("timelineResolutionHeight")) == tonumber(h) and #(t:GetItemListInTrack("video", 1) or {}) == 0 then return t end
  pcall(function() mp:DeleteTimelines({ t }) end)
  return nil
end

-- 1.95.70: a font put on this computer while DaVinci is open is not in its list
-- until it looks again (measured: then it draws at once, no restart). Still not
-- there -> the old font, so the Amharic never turns into boxes.
local oldFont = false
pcall(function()
  local fm, want = FU.FontManager, D.look and D.look.font
  local function has(f) local l = fm:GetFontList(); return l and l[f] ~= nil end
  if want and not has(want) then
    fm:ScanDir()
    -- 1.95.100: a weight (Black, Medium) may be listed as a face of its family;
    -- without it the Studio's own sans, which has digits and Latin letters
    local alt = D.look.alt
    local function face(f, s) local l = fm:GetFontList(); return l and type(l[f]) == "table" and l[f][s] ~= nil end
    if not has(want) then
      if alt and face(alt[1], alt[2]) then D.look.font = alt[1]; D.look.style = alt[2]; oldFont = true
      elseif has("Amharic Captions Sans") then D.look.font = "Amharic Captions Sans"; D.look.style = "Bold"; oldFont = true
      elseif has(OLDFONT) then D.look.font = OLDFONT; D.look.style = "Bold"; oldFont = true end
    end
  end
end)

-- ── 1.95.48: the Studio edit. Its timeline is used when it is in the project
-- (else imported); one the editor has re-cut since is captioned piece by
-- piece below, like any timeline of theirs.
local E = type(D.edit) == "table" and D.edit or nil
local editTl, imported = nil, nil
local function sigOk(t)
  local f = tonumber(t:GetSetting("timelineFrameRate")) or 30
  local s0 = t:GetStartFrame()
  local its = t:GetItemListInTrack("video", 1) or {}
  if #its ~= #(E.sig or {}) then return false end
  for i, it in ipairs(its) do
    if math.abs((it:GetStart() - s0) / f - E.sig[i] / E.fps) > 1.5 / f then return false end
  end
  return true
end
if E and E.file and E.name then
  local has = nil
  local cur = proj:GetCurrentTimeline()
  if cur and cur:GetName() == E.name then has = cur end
  if not has then
    for i = 1, proj:GetTimelineCount() do
      local t2 = proj:GetTimelineByIndex(i)
      if t2 and t2:GetName() == E.name then has = t2; break end
    end
  end
  if not has then
    local ok2, t3 = pcall(function() return mp:ImportTimelineFromFile(E.file, { timelineName = E.name, importSourceClips = true }) end)
    if ok2 and t3 then has, imported = t3, E.name end
  end
  if has then
    proj:SetCurrentTimeline(has)
    if sigOk(has) then editTl = has end
  end
end

-- ── where each of our videos is on a timeline: [tlStart, tlEnd) <- file seconds from src
local wanted = {}
for _, v in ipairs(D.videos or {}) do wanted[#wanted + 1] = v end
local function videoFor(mpi)
  local fp = mpi and mpi:GetClipProperty("File Path")
  if not fp or fp == "" then return nil end
  for _, v in ipairs(wanted) do if norm(v.path) == norm(fp) then return v end end
  for _, v in ipairs(wanted) do if base(v.path) == base(fp) then return v end end
  return nil
end
local function findPieces(t0)
  local pcs, w0, h0 = {}, nil, nil
  local rate = tonumber(t0:GetSetting("timelineFrameRate")) or 24
  for t = 1, t0:GetTrackCount("video") do
    for _, it in ipairs(t0:GetItemListInTrack("video", t) or {}) do
      local mpi = it.GetMediaPoolItem and it:GetMediaPoolItem()
      local v = videoFor(mpi)
      if v then
        -- 1.80.2: where this piece starts in the FILE, in seconds. DaVinci
        -- versions answer this differently (seconds, frames, or counted from the
        -- file's start timecode, e.g. 01:00:00:00) — the owner's test placed no
        -- caption at all. Every answer is kept; the one the captions fit wins.
        local cf = tonumber(mpi:GetClipProperty("FPS")) or rate
        local cands = {}
        local function add(x) if type(x) == "number" and x == x and x >= 0 then cands[#cands + 1] = x end end
        pcall(function() if it.GetSourceStartTime then add(it:GetSourceStartTime()) end end)
        pcall(function() if it.GetSourceStartFrame then add(it:GetSourceStartFrame() / cf) end end)
        pcall(function() if it.GetLeftOffset then add(it:GetLeftOffset() / cf) end end)
        local th, tm, ts, tf = (mpi:GetClipProperty("Start TC") or ""):match("(%d+)%D(%d+)%D(%d+)%D(%d+)")
        local tc = th and (tonumber(th) * 3600 + tonumber(tm) * 60 + tonumber(ts) + tonumber(tf) / cf) or 0
        for i = 1, #cands do if tc > 0 and cands[i] >= tc then add(cands[i] - tc) end end
        add(0)
        pcs[#pcs + 1] = { v = v, a = it:GetStart(), b = it:GetEnd(), cands = cands, src = cands[1], track = t }
        local res = mpi:GetClipProperty("Resolution") or ""
        local rw, rh = res:match("(%d+)%s*x%s*(%d+)")
        if rw and not w0 then w0, h0 = tonumber(rw), tonumber(rh) end
      end
    end
  end
  return pcs, w0, h0
end

-- 1.57: the open timeline when it has the video; else another timeline of
-- this project that has it; else a NEW timeline with the video (its own
-- size and frame rate) — nothing of yours is changed for that
local tl = proj:GetCurrentTimeline()
local pieces, vw, vh = {}, nil, nil
if editTl then
  -- the Studio's own edit: one piece, the captions at the edit's seconds
  local f = tonumber(editTl:GetSetting("timelineFrameRate")) or 30
  tl = editTl
  pieces = { { v = { cues = E.cues or {} }, a = tl:GetStartFrame(), b = tl:GetStartFrame() + math.floor(E.len / E.fps * f + 0.5), cands = { 0 }, src = 0, track = 1 } }
elseif tl then pieces, vw, vh = findPieces(tl) end
if #pieces == 0 then
  for i = 1, proj:GetTimelineCount() do
    local t2 = proj:GetTimelineByIndex(i)
    if t2 and not (tl and t2:GetName() == tl:GetName()) and not t2:GetName():find("^Amharic Captions") then
      local p2, w2, h2 = findPieces(t2)
      if #p2 > 0 then tl, pieces, vw, vh = t2, p2, w2, h2; proj:SetCurrentTimeline(t2); break end
    end
  end
end
local created, createdItem = nil, nil
if #pieces == 0 then
  -- the videos: already in the Media Pool, else imported
  local items, have = {}, {}
  pcall(function()
    for _, c in ipairs(mp:GetRootFolder():GetClipList() or {}) do
      local v = videoFor(c)
      if v and not have[v] then have[v] = c end
    end
  end)
  for _, v in ipairs(wanted) do
    local c = have[v]
    if not c then
      local got = mp:ImportMedia({ v.path }) or {}
      if #got == 0 then got = mp:ImportMedia({ (v.path:gsub("/", "\\")) }) or {} end
      c = got[1]
    end
    if c then items[#items + 1] = c end
  end
  if #items == 0 then
    local names = {}
    for _, v in ipairs(wanted) do names[#names + 1] = v.path end
    say({ tx("ቪዲዮውን ማስገባት አልተቻለም፦ ", "Could not bring in the video: ") .. table.concat(names, ", "),
          tx("ፋይሉ አሁንም እዚያ መኖሩን ያረጋግጡ፣ ወይም ቪዲዮውን ወደ Timeline ጎትተው እንደገና ይሞክሩ።", "Check the file is still there, or drag the video onto a timeline and try again.") })
    return
  end
  local nm = (base(wanted[1].path):gsub("%.[^.]*$", "")) .. " - captions"
  local nt = mp:CreateEmptyTimeline(nm) or mp:CreateEmptyTimeline(nm .. " " .. tostring(math.random(100, 999)))
  if not nt then say({ tx("አዲስ Timeline መስራት አልተቻለም።", "Could not make a new timeline.") }); return end
  proj:SetCurrentTimeline(nt)
  -- the video's own size and frame rate (a vertical video = a vertical timeline)
  pcall(function()
    local res = items[1]:GetClipProperty("Resolution") or ""
    local rw, rh = res:match("(%d+)%s*x%s*(%d+)")
    local fr = items[1]:GetClipProperty("FPS")
    nt:SetSetting("useCustomSettings", "1")
    if rw then
      nt:SetSetting("timelineResolutionWidth", rw); nt:SetSetting("timelineResolutionHeight", rh)
      nt:SetSetting("timelineOutputResolutionWidth", rw); nt:SetSetting("timelineOutputResolutionHeight", rh)
    end
    if fr and fr ~= "" and not nt:SetSetting("timelineFrameRate", tostring(fr)) then
      local t2 = rw and exactTimeline(nm .. " .", rw, rh, tonumber(fr), wanted[1].srt)
      if t2 then
        local want = nt:GetName()
        mp:DeleteTimelines({ nt }); nt = t2
        nt:SetName(want)
      end
    end
  end)
  mp:AppendToTimeline(items)
  tl = nt
  created, createdItem = nt:GetName(), items[1]
  pieces, vw, vh = findPieces(tl)
end
if not tl or #pieces == 0 then
  local names = {}
  for _, v in ipairs(wanted) do names[#names + 1] = base(v.path) end
  say({ tx("ቪዲዮው በዚህ Project ውስጥ አልተገኘም፦ ", "The video is not in this project: ") .. table.concat(names, ", "),
        tx("ቪዲዮውን ወደ Timeline ጎትተው እንደገና ይሞክሩ።", "Drag the video onto a timeline and try again.") })
  return
end
local fps = tonumber(tl:GetSetting("timelineFrameRate")) or 24
local W = tonumber(tl:GetSetting("timelineResolutionWidth")) or 1920
local H = tonumber(tl:GetSetting("timelineResolutionHeight")) or 1080
local s0 = tl:GetStartFrame()

-- ── where each piece starts in its file: a timeline the script just made
-- holds the whole video from its first frame; otherwise the answer the
-- captions fit best (the most captions inside the piece; ties: DaVinci's own)
local function fits(pc, s)
  local dur, n = (pc.b - pc.a) / fps, 0
  for _, c in ipairs(pc.v.cues or {}) do if c[2] > s and c[1] < s + dur then n = n + 1 end end
  return n
end
for _, pc in ipairs(pieces) do
  if created then
    pc.src = 0
  else
    local best, bn = pc.cands[1] or 0, -1
    for _, s in ipairs(pc.cands) do
      local n = fits(pc, s)
      if n > bn then best, bn = s, n end
    end
    pc.src = best
  end
end

-- ── every caption in timeline frames (a cue split by a cut = two captions)
local caps = {}
for _, pc in ipairs(pieces) do
  for _, c in ipairs(pc.v.cues or {}) do
    local a = pc.a + math.floor((c[1] - pc.src) * fps + 0.5)
    local b = pc.a + math.floor((c[2] - pc.src) * fps + 0.5)
    if a < pc.a then a = pc.a end
    if b > pc.b then b = pc.b end
    if b - a >= 2 then caps[#caps + 1] = { a = a, b = b, text = c[3] } end
  end
end
table.sort(caps, function(x, y) return x.a < y.a end)
local list = {}
for _, c in ipairs(caps) do                -- never two at once: the earlier one ends
  local prev = list[#list]
  if prev and c.a < prev.b then prev.b = c.a end
  if prev and prev.b - prev.a < 2 then list[#list] = nil end
  list[#list + 1] = c
end
if #list == 0 then
  -- what DaVinci answered, so a problem report can say why
  local p1 = pieces[1]
  local nc = #(p1.v.cues or {})
  local last = nc > 0 and p1.v.cues[nc][2] or 0
  local cs = {}
  for _, s in ipairs(p1.cands or {}) do cs[#cs + 1] = string.format("%.2f", s) end
  say({ tx("ቪዲዮው ተገኝቷል፣ ግን በTimeline ላይ ባሉት ክፍሎቹ ውስጥ ካፕሽን የለም።", "The video was found, but no captions fall in the parts of it on the timeline."),
        string.format("(%d piece(s); first: frames %d-%d at %s fps, file start %s s; tried %s; captions 0-%.1f s)",
          #pieces, p1.a, p1.b, tostring(fps), string.format("%.2f", p1.src or -1), table.concat(cs, " / "), last) })
  return
end

-- ── 1.95.102: PLAIN TEXT - the captions as DaVinci's own subtitles, on a new
-- timeline (owner: DaVinci users style them there). Measured in the free
-- DaVinci 21.1.1: a subtitle file always goes in after the timeline's last
-- clip (playhead and recordFrame are not looked at), so the subtitles go first
-- on an empty timeline and the edit (one block) or the video goes under them.
-- NEVER give a subtitle startFrame / endFrame: DaVinci stops (Sm2MpObject.cpp).
-- Checked after; not exactly right -> ours is taken away, the Text+ way below.
local S, under = nil, nil
if editTl then S, under = E, tl:GetMediaPoolItem()
elseif #pieces == 1 and #wanted == 1 then
  if created then S, under = wanted[1], createdItem
  else
    -- sent again: the timeline this script made, with only the whole video on it
    local nm = (base(wanted[1].path):gsub("%.[^.]*$", "")) .. " - captions"
    local v1 = tl:GetItemListInTrack("video", 1) or {}
    if tl:GetName():sub(1, #nm) == nm and tl:GetTrackCount("video") == 1 and #v1 == 1 and v1[1]:GetStart() == s0 and pieces[1].src < 0.05 then
      S, under = wanted[1], v1[1]:GetMediaPoolItem()
    end
  end
end
if S and S.srt and under then
  local nt, block = nil, nil
  local ok5 = pcall(function()
    local nm = created and (created .. " ") or ((editTl and "Amharic Captions - " or "") .. tl:GetName())
    nt = (editTl or created) and mp:CreateEmptyTimeline(nm) or nil
    if not nt then nt = mp:CreateEmptyTimeline(nm .. " " .. tostring(math.random(100, 999))) end
    nt:SetSetting("useCustomSettings", "1")
    for _, k in ipairs({ "timelineResolutionWidth", "timelineResolutionHeight", "timelineOutputResolutionWidth", "timelineOutputResolutionHeight", "timelineFrameRate" }) do
      local v = tl:GetSetting(k)
      if v and tostring(v) ~= "" and not nt:SetSetting(k, tostring(v)) and k == "timelineFrameRate" then
        local want = nt:GetName()
        local t2 = exactTimeline(want .. " .", W, H, fps, S.srt)
        if t2 then mp:DeleteTimelines({ nt }); nt = t2; nt:SetName(want) end
      end
    end
    proj:SetCurrentTimeline(nt)
    local sub = (mp:ImportMedia({ S.srt }) or {})[1] or (mp:ImportMedia({ (S.srt:gsub("/", "\\")) }) or {})[1]
    mp:AppendToTimeline({ sub })
    block = (mp:AppendToTimeline({ { mediaPoolItem = under, recordFrame = nt:GetStartFrame(), trackIndex = 1 } }) or {})[1]
  end)
  local good, subs = false, {}
  pcall(function()
    subs = nt:GetItemListInTrack("subtitle", 1) or {}
    good = ok5 and block ~= nil and #subs == S.srtN and block:GetStart() == nt:GetStartFrame()
      and math.abs((tonumber(nt:GetSetting("timelineFrameRate")) or 0) - fps) < 0.01
      and math.abs(subs[1]:GetStart() - nt:GetStartFrame() - S.srtA * fps) <= 2
  end)
  if good then
    pcall(function() nt:SetTrackName("subtitle", 1, "Amharic Captions") end)
    if created then                          -- the timeline made a moment ago: this one is it
      pcall(function() mp:DeleteTimelines({ tl }); nt:SetName(created) end)
    end
    proj:SetCurrentTimeline(nt)
    local lines = { "✓ " .. #subs .. tx(" ካፕሽኖች እንደ ተራ Subtitle ጽሑፍ ገብተዋል።", " captions are in as plain subtitles."),
      tx("ስታይል፦ አንድ ካፕሽን ይምረጡ → Inspector → Track — ፎንት፣ መጠን እና ቀለም ለሁሉም በአንድ ጊዜ።", "To style: click a caption → Inspector → Track — font, size and colour for all of them at once.") }
    if editTl then
      lines[#lines + 1] = tx("ቆረጣዎቹን ለማየት፦ በV1 ያለውን ብሎክ Right-click → «Decompose in Place»፣ ወይም Timeline «" .. tl:GetName() .. "»ን ይክፈቱ።",
                             "To see the cuts: right-click the block on V1 → «Decompose in Place», or open the timeline «" .. tl:GetName() .. "».")
    end
    say(lines, block)
    return
  end
  if nt then                                 -- ours only, taken away again
    pcall(function() proj:SetCurrentTimeline(tl) end)
    pcall(function() mp:DeleteTimelines({ nt }) end)
  end
end

-- ── the look: the font's height is a share of the picture's height; the
-- picture is the video's own area (a tall video on a wide timeline too)
local L = D.look or {}
local picW = W
if vw and vh and vh > 0 then picW = math.min(W, H * vw / vh) end
local tall = (vw and vh and vh > vw) or H > W
-- 1.95.48: the style's own size (the Studio's numbers, tall / wide frame)
local em = ((L.ems and L.ems[tall and 1 or 2]) or L.em or ((tall and 0.05 or 0.065) * (L.k or 1))) * H   -- pixels
-- the text's middle (0-1 from the top) for n lines: the Studio's dragged
-- height = the bottom edge; else its position (as amh_styles places them)
local lineH = em * 1.25 / H
local function middle(n)
  local h = n * lineH
  if type(L.y) == "number" then return L.y - h / 2 end
  if L.pos == "middle" then return 0.5 end
  if L.pos == "top" then return 0.12 + h / 2 end
  if L.pos == "safe" then return (tall and 0.70 or 0.84) - h / 2 end
  return (tall and 0.76 or 0.90) - h / 2
end
-- Text+ Size: of the frame width; 1.95.48: a Text+ draws smaller than the
-- Studio's font at the same em (dv, measured in DaVinci 21 against the MP4),
-- and an Ethiopic letter is ~0.48 em wide (one line where the MP4 has one)
local size = em * (L.dv or 1) / W
local perLine = math.max(6, math.floor(0.86 * picW / ((L.ems and 0.5 or 0.62) * em)))
local function chars(s) local n = 0; for _ in s:gmatch("[^\128-\191][\128-\191]*") do n = n + 1 end; return n end
local function wrap(s)
  -- two balanced lines (1.50): the space nearest the middle, when it fits
  if L.lines == 2 and s:find(" ") and chars(s) <= 2 * perLine then
    local n, best, bi, k = chars(s), nil, nil, 0
    for pos, ch in s:gmatch("()([^\128-\191][\128-\191]*)") do
      if ch == " " and (not best or math.abs(n - 1 - 2 * k) < best) then best, bi = math.abs(n - 1 - 2 * k), pos end
      k = k + 1
    end
    if bi then return s:sub(1, bi - 1) .. "\n" .. s:sub(bi + 1), 2 end
  end
  if chars(s) <= perLine then return s, 1 end
  local lines, cur = {}, ""
  for w in s:gmatch("%S+") do
    if cur ~= "" and chars(cur .. " " .. w) > perLine then lines[#lines + 1] = cur; cur = w
    else cur = (cur == "") and w or (cur .. " " .. w) end
  end
  if cur ~= "" then lines[#lines + 1] = cur end
  return table.concat(lines, "\n"), #lines
end
local function style(tool, text)
  local t, n = wrap(text)
  tool:SetInput("StyledText", t)
  tool:SetInput("Font", L.font or OLDFONT)
  tool:SetInput("Style", L.style or "Bold")
  tool:SetInput("Size", size)
  local c = L.color or { 1, 1, 1 }
  tool:SetInput("Red1", c[1]); tool:SetInput("Green1", c[2]); tool:SetInput("Blue1", c[3])
  tool:SetInput("Center", { 0.5, 1 - middle(n) })   -- Text+ counts from the bottom
  if L.box then
    local bc = L.boxColor or { 0, 0, 0 }
    -- 1.95.48: an element's colour can be set only after the tool lists its
    -- new inputs (else it stays Text+'s default: measured, a red outline)
    tool:SetInput("Enabled4", 1); tool:GetInputList(); tool:SetInput("Red4", bc[1]); tool:SetInput("Green4", bc[2]); tool:SetInput("Blue4", bc[3]); tool:SetInput("Alpha4", L.boxA or 0.6)
  elseif L.outline ~= false then
    tool:SetInput("Enabled2", 1); tool:GetInputList(); tool:SetInput("Thickness2", 0.08)
    tool:SetInput("Red2", 0); tool:SetInput("Green2", 0); tool:SetInput("Blue2", 0)
  end
end

-- ── 1) the captions timeline: the Studio's ready file, else a copy of yours,
-- emptied (same size/fps/start), and the captions made one by one
local function stamp() return tostring(math.random(100, 999)) end
local name = "Amharic Captions - " .. tl:GetName()
for i = 1, proj:GetTimelineCount() do
  if proj:GetTimelineByIndex(i):GetName() == name then name = name .. " " .. stamp() break end
end
local made, ct = 0, nil
if editTl and E.drt and W == E.w and H == E.h and math.abs(fps - E.fps) < 0.01 then
  -- 21.1.1 and newer only: the file is that version's, and a DaVinci that
  -- cannot read it stops with an "Unable to Import Project" box (measured)
  local v21 = false
  pcall(function()
    local v = R:GetVersion()
    v21 = (tonumber(v[1]) or 0) * 10000 + (tonumber(v[2]) or 0) * 100 + (tonumber(v[3]) or 0) >= 210101
  end)
  local ok4, t4 = false, nil
  if v21 then ok4, t4 = pcall(function() return mp:ImportTimelineFromFile(E.drt, { timelineName = name }) end) end
  if ok4 and t4 then
    -- DaVinci names it after the file: our own name back (an older captions
    -- track is known by it)
    pcall(function() if t4:GetName() ~= name then t4:SetName(name) end end)
    made = #(t4:GetItemListInTrack("video", 1) or {})
    local same4 = tonumber(t4:GetSetting("timelineResolutionWidth")) == W and tonumber(t4:GetSetting("timelineResolutionHeight")) == H
      and math.abs((tonumber(t4:GetSetting("timelineFrameRate")) or 0) - fps) < 0.01
    if made == E.drtN and same4 then
      ct = t4
      if oldFont then
        for _, it in ipairs(t4:GetItemListInTrack("video", 1)) do
          pcall(function() local x = it:GetFusionCompByIndex(1):FindToolByID("TextPlus"); x:SetInput("Font", L.font); x:SetInput("Style", L.style) end)
        end
      end
    else                                     -- not whole: ours only, taken away again
      made = 0
      proj:SetCurrentTimeline(tl)
      pcall(function() mp:DeleteTimelines({ t4 }) end)
    end
  end
end
if not ct then
ct = tl:DuplicateTimeline(name)
if not ct then say({ tx("የካፕሽን Timeline መስራት አልተቻለም።", "Could not make the captions timeline.") }); proj:SetCurrentTimeline(tl); return end
proj:SetCurrentTimeline(ct)
for _, kind in ipairs({ "video", "audio", "subtitle" }) do
  for t = 1, ct:GetTrackCount(kind) do
    if ct.SetTrackLock then ct:SetTrackLock(kind, t, false) end
    local all = ct:GetItemListInTrack(kind, t) or {}
    if #all > 0 then ct:DeleteClips(all, false) end
  end
end
local function tc(frame)
  local f = frame
  local h = math.floor(f / (fps * 3600)); f = f - h * fps * 3600
  local m = math.floor(f / (fps * 60)); f = f - m * fps * 60
  local s = math.floor(f / fps); f = f - s * fps
  return string.format("%02d:%02d:%02d:%02d", h, m, s, math.floor(f))
end
-- the split trick: a title at the caption's start, a "cutter" at its end,
-- then only the pieces that start at a caption's start stay (a cutter left out
-- where the next caption starts right there lost a caption: measured 1.95.70)
for _, c in ipairs(list) do
  ct:SetCurrentTimecode(tc(c.a))
  local it = ct:InsertFusionTitleIntoTimeline("Text+")
  local comp = it and it:GetFusionCompByIndex(1)
  local tool = comp and comp:FindToolByID("TextPlus")
  if tool then style(tool, c.text) end
  ct:SetCurrentTimecode(tc(c.b))
  ct:InsertFusionTitleIntoTimeline("Text+")
end
local starts = {}
for _, c in ipairs(list) do starts[c.a] = true end
local drop = {}
for _, it in ipairs(ct:GetItemListInTrack("video", 1) or {}) do
  if starts[it:GetStart()] then starts[it:GetStart()] = nil else drop[#drop + 1] = it end
end
if #drop > 0 then ct:DeleteClips(drop, false) end
for i, it in ipairs(ct:GetItemListInTrack("video", 1) or {}) do
  made = made + 1
  if it.SetName then pcall(function() it:SetName("Amharic caption " .. i) end) end
end
end

-- ── 2) onto your timeline: everything locked, one new track on top
proj:SetCurrentTimeline(tl)
local function snapshot()
  local out = {}
  for _, kind in ipairs({ "video", "audio", "subtitle" }) do
    for t = 1, tl:GetTrackCount(kind) do
      for _, it in ipairs(tl:GetItemListInTrack(kind, t) or {}) do
        out[#out + 1] = kind .. t .. ":" .. it:GetName() .. "@" .. it:GetStart() .. "-" .. it:GetEnd()
      end
    end
  end
  return out
end
local before = snapshot()
-- an older captions track of ours is turned off (kept: your edits in it stay)
local old = {}
for t = 1, tl:GetTrackCount("video") do
  local items = tl:GetItemListInTrack("video", t) or {}
  local ours = #items > 0
  for _, it in ipairs(items) do
    local n = it:GetName() or ""
    if not (n:find("^Amharic Captions") or n:find("^Amharic caption")) then ours = false end
  end
  if ours and (not tl.GetIsTrackEnabled or tl:GetIsTrackEnabled("video", t)) then old[#old + 1] = t end
end
local locks = {}
for _, kind in ipairs({ "video", "audio", "subtitle" }) do
  for t = 1, tl:GetTrackCount(kind) do
    locks[#locks + 1] = { kind, t, tl.GetIsTrackLocked and tl:GetIsTrackLocked(kind, t) or false }
    tl:SetTrackLock(kind, t, true)
  end
end
tl:AddTrack("video")
local top = tl:GetTrackCount("video")
local mpi = ct:GetMediaPoolItem()
local placed = mpi and mp:AppendToTimeline({ { mediaPoolItem = mpi, recordFrame = s0, trackIndex = top, mediaType = 1 } })
for _, l in ipairs(locks) do tl:SetTrackLock(l[1], l[2], l[3]) end
for _, t in ipairs(old) do if tl.SetTrackEnable then tl:SetTrackEnable("video", t, false) end end
if tl.SetTrackName then pcall(function() tl:SetTrackName("video", top, "Amharic Captions") end) end

-- ── 3) check: nothing of yours moved
local after = snapshot()
local same = #after >= #before
local seen = {}
for _, s in ipairs(after) do seen[s] = true end
for _, s in ipairs(before) do if not seen[s] then same = false end end
local lines = {}
if not placed or #placed == 0 then
  lines[#lines + 1] = tx("ካፕሽኖቹ ተሰርተዋል (Timeline «" .. name .. "»)፣ ግን በቪዲዮዎ ላይ መጨመር አልተቻለም። ከMedia Pool ወደ ላይኛው track ይጎትቱት።",
                         "The captions are made (timeline «" .. name .. "»), but could not be put on your video. Drag it from the Media Pool onto a top track.")
else
  lines[#lines + 1] = "✓ " .. made .. tx(" ካፕሽኖች በV" .. top .. " ላይ ገብተዋል።", " captions are on track V" .. top .. ".")
  lines[#lines + 1] = tx("ለማረም፦ በV" .. top .. " ያለውን ብሎክ Right-click → «Decompose in Place» — እያንዳንዱ ካፕሽን የራሱ Text+ ይሆናል (Inspector → Text)።",
                         "To edit: right-click the block on V" .. top .. " → «Decompose in Place» — every caption becomes its own Text+ (Inspector → Text).")
  if #old > 0 then lines[#lines + 1] = tx("የቀድሞው ካፕሽን track (V" .. table.concat(old, ", V") .. ") ጠፍቷል (አልተሰረዘም)።", "Your older captions track (V" .. table.concat(old, ", V") .. ") is turned off (not deleted).") end
end
if vw and vh and vh > vw and W > H then
  lines[#lines + 1] = tx("ምክር፦ ቪዲዮው ቁመታዊ ነው ግን Timeline ስፋታዊ (" .. W .. "×" .. H .. ") ነው — ለTikTok/Reels Timeline 1080×1920 ያድርጉ።",
                         "Tip: the video is vertical but the timeline is wide (" .. W .. "×" .. H .. ") — for TikTok/Reels use a 1080×1920 timeline.")
end
if editTl then
  lines[#lines + 1] = imported and tx("✓ የStudio ኤዲትዎ Timeline «" .. imported .. "» ሆኖ ገብቷል — ፍሬም፣ ቆረጣዎች፣ ፍጥነት፣ ፊት መከተል እና zoom።",
                                      "✓ Your Studio edit came in as the timeline «" .. imported .. "» — frame, cuts, speed, face-follow and zooms.")
                               or tx("✓ የStudio ኤዲትዎ፦ Timeline «" .. tl:GetName() .. "»።", "✓ Your Studio edit: the timeline «" .. tl:GetName() .. "».")
end
if created then
  lines[#lines + 1] = tx("✓ አዲስ Timeline «" .. created .. "» ከቪዲዮዎ ጋር ተሰርቷል (በMedia Pool ውስጥ)።", "✓ A new timeline «" .. created .. "» was made with your video (in the Media Pool).")
end
lines[#lines + 1] = same and tx("✓ ቪዲዮዎ አልተነካም።", "✓ Your video was not touched.")
                         or tx("⚠ በTimelineዎ ውስጥ የተቀየረ ነገር አለ — Ctrl+Z ይጫኑ።", "⚠ Something in your timeline changed — press Ctrl+Z.")
say(lines, same and placed and placed[1] or nil)
