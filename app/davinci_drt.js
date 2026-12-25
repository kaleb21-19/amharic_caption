/*
 * davinci_drt.js — 1.95.70: the captions as ONE ready DaVinci timeline file
 * (.drt). Measured in DaVinci 21.1.1 (free): the script used to move DaVinci's
 * playhead twice per caption, ~0.34 s each (60 captions = 66 s); importing this
 * file puts 60 captions in 0.6 s and 400 in 0.9 s. Every caption is still its
 * own Text+. A .drt is a zip of XML; a caption's Text+ is a Fusion composition
 * in hex. The template below is a real DaVinci export with the project
 * settings, thumbnail, audio mixer, paths and computer id taken out.
 * Pure (tests: test_davinci.js). The look must stay the same as style() in
 * amh_davinci.lua, which still makes the captions when DaVinci is older than
 * 21.1.1 or refuses this file.
 */
(function (root) {
  'use strict';
  const PROJECT = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!--DbAppVer="21.1.1.0010" DbPrjVer="17"-->',
    '<SM_Project DbId="@0@">',
    '<FieldsBlob>000000010000000900000026005400650078007400520065006e006400650072004900740065006d005600650063004200410000000c00ffffffff0000001e00500072006f006a00650063007400460065006100740075007200650073000000050000000000000000030000002e00500072006f006a00650063007400440062004d006900670072006100740069006f006e00530074006100740065000000040000000000000000030000004000490073005400720061006e00730063007200690062006500570069007400680053007000650061006b006500720044006500740065006300740069006f006e0000000100000000002e0049007300500072006f006a0065006300740041006700650049006e004d006900630072006f00530065006300730000000100010000001400470061006c006c0065007200790052006500660000000a000000004800340064003000630034003600640061002d0066003100330065002d0034006600640035002d0062006600630035002d003200390038006200380066003100320039006200610039000000260046007500730069006f006e00530069007a0069006e006700560065007200730069006f006e0000000200000000020000001c0046004300540069006d0065007200310054004300540069006d00650000000600000000000000000000000028004100750074006f005300740069006e006700650072004c0069006e006b005300740061007400650000000c00000000620000000100000006000000020035000000020000000001000000020034000000020000000001000000020033000000020000000001000000020032000000020000000001000000020031000000020000000001000000020030000000020000000001</FieldsBlob>',
    '<LockId/>',
    '<User/>',
    '<Folder/>',
    '<UserId>-1</UserId>',
    '<SysId>000000000000</SysId>',
    '<ProjectId>0</ProjectId>',
    '<UpToDate>true</UpToDate>',
    '<OrigProjUpToDate>true</OrigProjUpToDate>',
    '<RevivalTaskSetID>-1</RevivalTaskSetID>',
    '<PlayHeadsSplitDisplay>false</PlayHeadsSplitDisplay>',
    '<LastModTimeInSecs>0</LastModTimeInSecs>',
    '<UpgradeLockSysId/>',
    '<ProjectAgeInMs>0</ProjectAgeInMs>',
    '<ProjectName>@NAME@</ProjectName>',
    '<FolderMap/>',
    '<TimelineVec/>',
    '<TimelineHandleVec>',
    '<Element>@1@</Element>',
    '</TimelineHandleVec>',
    '<CurrentTimelineIndex>0</CurrentTimelineIndex>',
    '<StreamCursorVector>',
    '<Element>0</Element>',
    '</StreamCursorVector>',
    '<StreamIdVector>',
    '<Element>0</Element>',
    '</StreamIdVector>',
    '<StreamPlayHeadVector>',
    '<Element>1</Element>',
    '</StreamPlayHeadVector>',
    '<StreamAdvanceVector>',
    '<Element>1</Element>',
    '</StreamAdvanceVector>',
    '<GangPlayHeadVector>',
    '<Element>1</Element>',
    '</GangPlayHeadVector>',
    '<NumTotalStreams>1</NumTotalStreams>',
    '<NumPlayStreams>1</NumPlayStreams>',
    '<CurrentStreamId>0</CurrentStreamId>',
    '<PlayingStreamId>0</PlayingStreamId>',
    '<PlayHeadMode>0</PlayHeadMode>',
    '<CommonConfig/>',
    '<DeletedSsnList/>',
    '<IsADeliverableProject>false</IsADeliverableProject>',
    '<DeliverableProjectEDLStr/>',
    '<DeliverableSessionName/>',
    '<NumReader>0</NumReader>',
    '<ClipInfoSeed>0</ClipInfoSeed>',
    '<ReelSeed>0</ReelSeed>',
    '<EDLSeed>0</EDLSeed>',
    '<RenderTextEnabled>true</RenderTextEnabled>',
    '<RenderTextGanged>true</RenderTextGanged>',
    '<RenderTextPrefixed>true</RenderTextPrefixed>',
    '<activeStereoLeftSession/>',
    '<activeStereoRightSession/>',
    '<IsAutoSave>false</IsAutoSave>',
    '<ProjRef/>',
    '<Thumbnails/>',
    '<MediaPool>',
    '<Sm2MediaPool DbId="@2@">',
    '<FieldsBlob>00000001000000010000001a0052006f006f00740046006f006c0064006500720052006500660000000a0000000048@x7@</FieldsBlob>',
    '<SmartFolderVec/>',
    '<StereoSource>2</StereoSource>',
    '</Sm2MediaPool>',
    '</MediaPool>',
    '<ProjectVersion>17</ProjectVersion>',
    '<GroupList/>',
    '<GroupListObj>',
    '<Sm2GroupList DbId="@3@">',
    '<FieldsBlob/>',
    '<GroupList/>',
    '<LockSysId/>',
    '<DbSavedTime>0</DbSavedTime>',
    '</Sm2GroupList>',
    '</GroupListObj>',
    '<IsLiveCollaborationEnabled>false</IsLiveCollaborationEnabled>',
    '<LockableBlobMap>',
    '<Sm2LockableBlobMap DbId="@4@">',
    '<FieldsBlob/>',
    '<LocableBlobSet>',
    '<Element>',
    '<Sm2MediaPoolLockableBlob DbId="@5@">',
    '<FieldsBlob/>',
    '<BlobOwner>@2@</BlobOwner>',
    '<DbSavedTime>0</DbSavedTime>',
    '</Sm2MediaPoolLockableBlob>',
    '</Element>',
    '</LocableBlobSet>',
    '</Sm2LockableBlobMap>',
    '</LockableBlobMap>',
    '<PowerNodeList>',
    '<ListMgt::LmPowerNodeList DbId="@6@">',
    '<FieldsBlob/>',
    '<PowerNodes/>',
    '<LockSysId/>',
    '<DbSavedTime>0</DbSavedTime>',
    '</ListMgt::LmPowerNodeList>',
    '</PowerNodeList>',
    '<Notes/>',
    '<FaceTaggingClipVec/>',
    '<FaceTaggingPeopleVec/>',
    '</SM_Project>'].join('\n');
  const POOL = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!--DbAppVer="21.1.1.0010" DbPrjVer="17"-->',
    '<Sm2MpFolder DbId="@7@">',
    '<FieldsBlob/>',
    '<Name>Master</Name>',
    '<UniqueMediaPoolItemId>@8@</UniqueMediaPoolItemId>',
    '<MediaVec>',
    '<Element>',
    '<Sm2MpTimelineClip DbId="@9@">',
    '<FieldsBlob/>',
    '<Name>@NAME@</Name>',
    '<MpFolder>@7@</MpFolder>',
    '<UniqueMediaPoolItemId>@10@</UniqueMediaPoolItemId>',
    '<MarkIn/>',
    '<MarkInVideo/>',
    '<MarkInAudio/>',
    '<MarkOut/>',
    '<MarkOutVideo/>',
    '<MarkOutAudio/>',
    '<CurPlayheadPosition>0</CurPlayheadPosition>',
    '<PinsBA/>',
    '<VirtualAudioTracksBA/>',
    '<MatteVec/>',
    '<AudioSource>AUDIO_SOURCE_EMBEDDED</AudioSource>',
    '<PTZRPresetType>0</PTZRPresetType>',
    '<SlateTC>-68719476737</SlateTC>',
    '<TimelineSharedHandle>',
    '<Sm2Timeline DbId="@1@">',
    '<FieldsBlob/>',
    '<Name>@NAME@</Name>',
    '<MpTimelineClip>@9@</MpTimelineClip>',
    '<Sequence>',
    '<Sm2Sequence DbId="@11@">',
    '<FieldsBlob>00000001000000020000001a00530065007100750065006e00630065005300650074007500700000000c000000016d000000000000000300000000305d0042000000000000000000000000000000640000000000000006@RES@000000000000000000000000000000000000803f000000000000001e000000000000000000000000ffffffff000000000000000000000000fffffffe0000000000000001000000000000000000000000000000c40000000000000005000000000000002b00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000a00000000000000000000000000000000000000000000000000000000000004380000000000000780000000000000000000000000000000000000803f00000000ffffffff00000000000000010000000000000221000000000000000000000000000000000000000000000000000000000000000000000000000000000000003f0000003f0000000000000015100e1800200ee80202800304a00301a8030eb003010000000c0053006500710052006500660000000a0000000048@x15@</FieldsBlob>',
    '<UniqueSequenceId>@12@</UniqueSequenceId>',
    '<MediaExtents>@EXT@</MediaExtents>',
    '<FrameRate>@FPS@</FrameRate>',
    '<Resolution>@RES@</Resolution>',
    '<VideoTrackVec/>',
    '<AudioTrackVec/>',
    '<Parent>@1@</Parent>',
    '<pLmVerTable>',
    '<ListMgt::LmVersionTable DbId="@13@">',
    '<FieldsBlob>00000001000000010000002200410063007400690076006500560065007200730069006f006e0054007900700065000000020000000000</FieldsBlob>',
    '<VerType>1</VerType>',
    '<pActive>@14@</pActive>',
    '<Locals>',
    '<Element>',
    '<ListMgt::LmVersion DbId="@14@">',
    '<FieldsBlob/>',
    '<Name>Version 1</Name>',
    '<HasCorrection>false</HasCorrection>',
    '<VerType>1</VerType>',
    '<ImplVersion>1</ImplVersion>',
    '<IncludedInRecording>true</IncludedInRecording>',
    '<FlatPassEnabled>false</FlatPassEnabled>',
    '<RGBAOutputEnabled>false</RGBAOutputEnabled>',
    '<Body>8128b52ffd20605d020014040a5610011a4808b80810800f1d0000803f20b80828800f350000803f38b80840800f48ffffffff0f7a240000803f0020c0970d60b6d284ea06100120b6d284ea060200333df0039401</Body>',
    '<UseVersionClipProcParams>true</UseVersionClipProcParams>',
    '</ListMgt::LmVersion>',
    '</Element>',
    '</Locals>',
    '<DbSavedTime>0</DbSavedTime>',
    '</ListMgt::LmVersionTable>',
    '</pLmVerTable>',
    '<LastChangedTime>0</LastChangedTime>',
    '<RenderCacheBA>00000024789c6366606440018c4b1f30a001001b3f018b</RenderCacheBA>',
    '<AuxRenderCacheBA>00000024789c6366606440018c4b1f30a001001b3f018b</AuxRenderCacheBA>',
    '<UIElementsState/>',
    '<NumOutputAudioChannels>2</NumOutputAudioChannels>',
    '<OutputAudioGain>0</OutputAudioGain>',
    '<PinsBA/>',
    '<ImportExportMetadataBA/>',
    '<LockSysId/>',
    '<DbSavedTime>0</DbSavedTime>',
    '</Sm2Sequence>',
    '</Sequence>',
    '<OfflineFrameOffset>0</OfflineFrameOffset>',
    '<PTZRPresetType>0</PTZRPresetType>',
    '<VideoStereoSource>0</VideoStereoSource>',
    '<Type>0</Type>',
    '<ImportExportMetadataBA/>',
    '<EnableLTC>false</EnableLTC>',
    '<LTCSyncDelay>0</LTCSyncDelay>',
    '<EnableAudio>false</EnableAudio>',
    '<AudioSyncDelay>0</AudioSyncDelay>',
    '<ModTimeInSecs>0</ModTimeInSecs>',
    '<CreateTimeInSecs>0</CreateTimeInSecs>',
    '</Sm2Timeline>',
    '</TimelineSharedHandle>',
    '<VideoMetadata/>',
    '<MediaMetadata/>',
    '</Sm2MpTimelineClip>',
    '</Element>',
    '</MediaVec>',
    '<MediaPool>@2@</MediaPool>',
    '<Folded>true</Folded>',
    '<ColorTag>FOLDER_COLOR_NONE</ColorTag>',
    '<LockSysId/>',
    '<DbSavedTime>0</DbSavedTime>',
    '</Sm2MpFolder>'].join('\n');
  const SEQ = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!--DbAppVer="21.1.1.0010" DbPrjVer="17"-->',
    '<Sm2SequenceContainer DbId="@15@">',
    '<FieldsBlob/>',
    '<VideoTrackVec>',
    '<Element>',
    '<Sm2TiTrack DbId="@16@">',
    '<FieldsBlob>000000010000000100000012004e0075006d004c00610079006500720073000000020000000000</FieldsBlob>',
    '<Type>0</Type>',
    '<SubType>0</SubType>',
    '<Flags>0</Flags>',
    '<Sequence>@11@</Sequence>',
    '<Items>',
    '@CLIPS@',
    '</Items>',
    '<FusionCompHolderItems/>',
    '<UserDefinedName/>',
    '<LayersVec/>',
    '</Sm2TiTrack>',
    '</Element>',
    '</VideoTrackVec>',
    '<AudioTrackVec>',
    '<Element>',
    '<Sm2TiTrack DbId="@17@">',
    '<FieldsBlob>000000010000000200000012004e0075006d004c006100790065007200730000000200000000000000003e004500780063006c0075006400650054007200610063006b00460072006f006d00530065007100750065006e0063006500430061006300680069006e0067000000010001</FieldsBlob>',
    '<Type>1</Type>',
    '<SubType>0</SubType>',
    '<Flags>0</Flags>',
    '<Sequence>@11@</Sequence>',
    '<Items/>',
    '<FusionCompHolderItems/>',
    '<UserDefinedName/>',
    '<LayersVec/>',
    '</Sm2TiTrack>',
    '</Element>',
    '</AudioTrackVec>',
    '<SubtitleTrackVec/>',
    '<GeometryTrackVec/>',
    '<DbSavedTime>0</DbSavedTime>',
    '</Sm2SequenceContainer>'].join('\n');
  const CLIP = [
    '<Element>',
    '<Sm2TiVideoClip DbId="@ID@">',
    '<FieldsBlob>000000020000002e800a190a132205546578742b4a05546578742ba801@VSTART@200148011210000000000000000600000000ffffffff</FieldsBlob>',
    '<PrettyType>Fusion Title</PrettyType>',
    '<Name>@NAME@</Name>',
    '<Start>@START@</Start>',
    '<Duration>@LEN@</Duration>',
    '<LinkedItemSync/>',
    '<WasDisbanded>false</WasDisbanded>',
    '<MarkersBA/>',
    '<UiMemento>0</UiMemento>',
    '<Flags>0</Flags>',
    '<PriorityIndex>0</PriorityIndex>',
    '<EffectFiltersBA/>',
    '<ImportExportMetadataBA/>',
    '<RenderTextEnabled>true</RenderTextEnabled>',
    '<RenderTextGanged>true</RenderTextGanged>',
    '<RenderTextPrefixed>true</RenderTextPrefixed>',
    '<CompositionTable>',
    '<Sm2TiCompositionTable DbId="@ID@">',
    '<FieldsBlob>000000010000000200000016004c006100730074004d006f006400540069006d006500000004000000000036a054010000002c0046007500730069006f006e00530074006100720074004600720061006d0065004f00660066007300650074000000020000000000</FieldsBlob>',
    '<DbSavedTime>0</DbSavedTime>',
    '<CompositionBA>@COMP@</CompositionBA>',
    '<ActiveCompositionIdx>0</ActiveCompositionIdx>',
    '</Sm2TiCompositionTable>',
    '</CompositionTable>',
    '<In/>',
    '<MixedFrameRateAlignment>0</MixedFrameRateAlignment>',
    '<MediaStartTime>0</MediaStartTime>',
    '<MediaFilePath/>',
    '<MediaReelNumber/>',
    '<MediaFrameRate>@FPS@</MediaFrameRate>',
    '<MediaTimemapBA>024013ddddddddddde</MediaTimemapBA>',
    '<LastChangedTime>0</LastChangedTime>',
    '<LastRenderedTime>0</LastRenderedTime>',
    '<IsMarkedForCaching>false</IsMarkedForCaching>',
    '<IsForceConformed>true</IsForceConformed>',
    '<MatchConflictState>0</MatchConflictState>',
    '<UseOppositeSrcForLeftEye>false</UseOppositeSrcForLeftEye>',
    '<UseOppositeSrcForRightEye>false</UseOppositeSrcForRightEye>',
    '<RenderCacheBA/>',
    '<CurrentSelectorIdx>-14277078</CurrentSelectorIdx>',
    '<IsPreConformed>false</IsPreConformed>',
    '<PreConformMediaExtents>00000100000030c20000010000003042</PreConformMediaExtents>',
    '<MediaMetadata/>',
    '<Thumbnail>',
    '<BtThumnail DbId="@ID@">',
    '<FieldsBlob/>',
    '<ImgWidth>-1</ImgWidth>',
    '<ImgHeight>-1</ImgHeight>',
    '<Buffer/>',
    '</BtThumnail>',
    '</Thumbnail>',
    '<ThumbnailDirtyFlag>true</ThumbnailDirtyFlag>',
    '</Sm2TiVideoClip>',
    '</Element>'].join('\n');
  const COMP_HEAD = '00000001000000040000000a0063006f0075006e00740000000200000000010000000c0030005f006e0061006d00650000000a000000001a0043006f006d0070006f0073006900740069006f006e002000310000001a0030005f006d006500640069006100490064004c0069007300740000000b00000000000000000c0030005f00640061007400610000000c00';
  const IDS = 18, SEQ_ID = 15;          // how many ids the template has; the sequence file's own

  // ── bytes, as strings of 0-255 (the app's writeFileSync takes 'latin1')
  const hex = (s) => { let o = ''; for (let i = 0; i < s.length; i++) o += (s.charCodeAt(i) < 16 ? '0' : '') + s.charCodeAt(i).toString(16); return o; };
  const unhex = (h) => h.replace(/../g, (x) => String.fromCharCode(parseInt(x, 16)));
  const utf8 = (s) => unescape(encodeURIComponent(s));
  const be4 = (n) => String.fromCharCode(n >>> 24 & 255, n >>> 16 & 255, n >>> 8 & 255, n & 255);
  const le2 = (n) => String.fromCharCode(n & 255, n >>> 8 & 255);
  const le4 = (n) => le2(n & 65535) + le2(n >>> 16);
  const be8hex = (n) => Math.round(n).toString(16).padStart(16, '0');
  function f8hex(n) { const b = new DataView(new ArrayBuffer(8)); b.setFloat64(0, n, true); let o = ''; for (let i = 0; i < 8; i++) o += b.getUint8(i).toString(16).padStart(2, '0'); return o; }
  function varint(n) { let o = ''; while (n > 127) { o += String.fromCharCode(n % 128 + 128); n = Math.floor(n / 128); } return hex(o + String.fromCharCode(n)); }
  // a zlib stream of plain (stored) blocks: nothing to compress with needed
  function zlibStored(s) {
    let out = '\x78\x01', a = 1, b = 0;
    for (let i = 0; i === 0 || i < s.length; i += 65535) {
      const p = s.slice(i, i + 65535);
      out += (i + 65535 >= s.length ? '\x01' : '\x00') + le2(p.length) + le2(65535 - p.length) + p;
    }
    for (let i = 0; i < s.length; i++) { a = (a + s.charCodeAt(i)) % 65521; b = (b + a) % 65521; }
    return out + be4(((b << 16) | a) >>> 0);
  }
  const CRC = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xEDB88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
  const crc32 = (s) => { let c = 0xFFFFFFFF; for (let i = 0; i < s.length; i++) c = CRC[(c ^ s.charCodeAt(i)) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
  function zipStored(files) {
    let out = '', dir = '';
    files.forEach(([name, data]) => {
      const rest = le2(20) + le2(0) + le2(0) + le2(0) + le2(0x2821) + le4(crc32(data)) + le4(data.length) + le4(data.length) + le2(name.length) + le2(0);
      dir += 'PK\x01\x02' + le2(20) + rest + le2(0) + le2(0) + le2(0) + le4(0) + le4(out.length) + name;
      out += 'PK\x03\x04' + rest + name + data;
    });
    return out + dir + 'PK\x05\x06' + le2(0) + le2(0) + le2(files.length) + le2(files.length) + le4(dir.length) + le4(out.length) + le2(0);
  }
  const uuid = () => 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () => Math.floor(Math.random() * 16).toString(16));
  const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const luaStr = (s) => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, '\\n') + '"';
  const n6 = (n) => String(Math.round(n * 1e6) / 1e6);

  // ── the captions in frames: never two at once, at least 2 frames (as the script does)
  const r3 = (n) => Math.round(Number(n) * 1000) / 1000;
  function frames(cues, fps, len) {
    const caps = [], list = [];
    cues.forEach((c) => {
      const a = Math.max(0, Math.round(r3(c.start) * fps)), b = Math.min(len, Math.round(r3(c.end) * fps));
      if (c.text && b - a >= 2) caps.push({ a, b, text: c.text });
    });
    caps.sort((x, y) => x.a - y.a);
    caps.forEach((c) => {
      const prev = list[list.length - 1];
      if (prev && c.a < prev.b) prev.b = c.a;
      if (prev && prev.b - prev.a < 2) list.pop();
      list.push(c);
    });
    return list;
  }

  // ── the look: the same numbers as style() in amh_davinci.lua
  const chars = (s) => Array.from(s).length;
  function wrap(s, perLine, two) {
    const u = Array.from(s), n = u.length;
    if (two && s.includes(' ') && n <= 2 * perLine) {
      let best = null, at = -1;
      u.forEach((ch, k) => { const d = Math.abs(n - 1 - 2 * k); if (ch === ' ' && (best === null || d < best)) { best = d; at = k; } });
      return [u.slice(0, at).join('') + '\n' + u.slice(at + 1).join(''), 2];
    }
    if (n <= perLine) return [s, 1];
    const lines = []; let cur = '';
    s.split(/\s+/).filter(Boolean).forEach((w) => {
      if (cur && chars(cur + ' ' + w) > perLine) { lines.push(cur); cur = w; } else cur = cur ? cur + ' ' + w : w;
    });
    if (cur) lines.push(cur);
    return [lines.join('\n'), lines.length];
  }
  function inputs(text, L, W, H) {
    const tall = H > W;
    const em = ((L.ems && L.ems[tall ? 0 : 1]) || (tall ? 0.05 : 0.065) * (L.k || 1)) * H;
    const perLine = Math.max(6, Math.floor(0.86 * W / ((L.ems ? 0.5 : 0.62) * em)));
    const [t, n] = wrap(text, perLine, L.lines === 2);
    const h = n * em * 1.25 / H;
    const mid = typeof L.y === 'number' ? r3(L.y) - h / 2 : L.pos === 'middle' ? 0.5 : L.pos === 'top' ? 0.12 + h / 2
      : L.pos === 'safe' ? (tall ? 0.70 : 0.84) - h / 2 : (tall ? 0.76 : 0.90) - h / 2;
    const c = L.color || [1, 1, 1], o = { StyledText: luaStr(t), Font: luaStr(L.font || 'Amharic Captions Sans'), Style: luaStr(L.style || 'Bold'),
      Size: n6(em * (L.dv || 1) / W), Red1: n6(c[0]), Green1: n6(c[1]), Blue1: n6(c[2]), Center: '{ 0.5, ' + n6(1 - mid) + ' }' };
    if (L.box) { const b = L.boxColor || [0, 0, 0]; Object.assign(o, { Enabled4: '1', Red4: n6(b[0]), Green4: n6(b[1]), Blue4: n6(b[2]), Alpha4: n6(L.boxA || 0.6) }); }
    else if (L.outline !== false) Object.assign(o, { Enabled2: '1', Thickness2: '0.08', Softness2: '1', Red2: '0', Green2: '0', Blue2: '0' });
    return o;
  }
  function comp(o, len, W, H) {
    const all = Object.assign({ GlobalOut: String(len - 1), Width: String(W), Height: String(H), UseFrameFormatSettings: '1' }, o,
      { VerticalJustificationNew: '3', HorizontalJustificationNew: '3' });
    const body = utf8('Composition { CurrentTime = 0, RenderRange = { 0, ' + (len - 1) + ' }, GlobalRange = { 0, ' + (len - 1) +
      ' }, CurrentID = 3, HiQ = true, PlaybackUpdateMode = 0, StereoMode = false, Version = "DaVinci Resolve 21.1.1.0010", SavedOutputs = 0, HeldTools = 0, DisabledTools = 0, LockedTools = 0, AudioOffset = 0, Resumable = true, OutputClips = { }, CustomData = { TEMPLATE_ID = "Text+" }, Frames = { }, ' +
      'Prefs = { Comp = { FrameFormat = { Width = ' + W + ', Height = ' + H + ', GuideRatio = 1.77777777777778, DepthFull = 3, DepthPreview = 3, DepthInteractive = 3, }, } }, ' +
      'Tools = { Template = TextPlus { CtrlWZoom = false, Inputs = { ' + Object.keys(all).map((k) => k + ' = Input { Value = ' + all[k] + ', }, ').join('') +
      '}, ViewInfo = OperatorInfo { Pos = { 220, 49.5 } }, Version = 1 }, MediaOut1 = MediaOut { Inputs = { Index = Input { Value = "0", }, Input = Input { SourceOp = "Template", Source = "Output", } }, ViewInfo = OperatorInfo { Pos = { 440, 49.5 } }, } } }') + '\0';
    const raw = unhex(COMP_HEAD) + be4(body.length) + body;
    return hex(be4(raw.length) + zlibStored(raw));
  }

  // p = { name, fps, W, H, len (frames), cues: [{ start, end, text }] (seconds, plain text), look }
  // -> { data: the .drt as a latin1 string, n: captions } or null (nothing to put)
  function captionsDrt(p) {
    const fps = p.fps, W = p.W, H = p.H, list = frames(p.cues || [], fps, p.len);
    if (!list.length || !(W > 0 && H > 0 && fps > 0)) return null;
    const ids = Array.from({ length: IDS }, uuid), s0 = Math.round(3600 * fps), rate = f8hex(fps) + '0000000000000000';
    const put = (s, v) => s.replace(/@(x?)(\d+)@/g, (_, x, i) => (x ? ids[i].replace(/./g, (ch) => '00' + hex(ch)) : ids[i]))
      .replace(/@([A-Z]+)@/g, (_, k) => (k === 'ID' ? uuid() : v[k]));
    const v = { NAME: xmlEsc(p.name), RES: be8hex(W) + be8hex(H), FPS: rate, EXT: f8hex(3600) + f8hex(list[list.length - 1].b / fps),
      CLIPS: list.map((c, i) => put(CLIP, { START: s0 + c.a, LEN: c.b - c.a, NAME: 'Amharic caption ' + (i + 1), VSTART: varint(s0 + c.a), FPS: rate,
        COMP: comp(inputs(c.text, p.look || {}, W, H), c.b - c.a, W, H) })).join('\n') };
    return { n: list.length, data: zipStored([['project.xml', utf8(put(PROJECT, v))], ['MediaPool/Master/MpFolder.xml', utf8(put(POOL, v))],
      ['SeqContainer/' + ids[SEQ_ID] + '.xml', utf8(put(SEQ, v))]]) };
  }

  const api = { captionsDrt, frames, inputs, wrap };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.AmhDaVinciDrt = api;
})(typeof window !== 'undefined' ? window : this);
