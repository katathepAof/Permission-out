(() => {
  'use strict';

  const MAX_FILE_BYTES = 100 * 1024 * 1024;
  const FEATURE_BATCH_SIZE = 75;
  const state = { datasets: [], busy: false, query: '', filter: 'all', loadErrors: {} };
  const publishInFlight = new Set();
  const SAFE_ERRORS = Object.freeze({
    load: 'ดึงข้อมูลไม่สำเร็จ กรุณาลองใหม่อีกครั้ง',
    upload: 'อัปโหลดไม่สำเร็จ กรุณาตรวจสอบไฟล์แล้วลองใหม่อีกครั้ง',
    import: 'นำเข้าไม่สำเร็จ กรุณาตรวจสอบไฟล์แล้วลองใหม่อีกครั้ง',
    publish: 'เผยแพร่หรือย้อนกลับไม่สำเร็จ กรุณาลองใหม่อีกครั้ง'
  });
  function safeError(kind) { return SAFE_ERRORS[kind] || SAFE_ERRORS.load; }
  function logTechnicalError(contextName, error) { console.error(`[admin-data] ${contextName}`, error); }

  function context() {
    return window.permissionOutAdminContext;
  }

  function canUpdateSource(source) {
    const moduleKey = source === 'mod2' ? 'mod2' : 'mod1';
    return context()?.canAccessModule?.(moduleKey, 'update') === true;
  }

  function el(tag, className = '', text = '') {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function formatNumber(value) {
    return Number(value || 0).toLocaleString('th-TH');
  }

  function formatDate(value) {
    if (!value) return '—';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('th-TH');
  }

  function formatBytes(value) {
    const bytes = Number(value || 0);
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  }

  async function api(path, options = {}) {
    const auth = context();
    const { data } = await auth.client.auth.getSession();
    const token = data.session?.access_token;
    if (!token) throw new Error('เซสชันหมดอายุ กรุณาเข้าสู่ระบบใหม่');
    const headers = new Headers(options.headers || {});
    headers.set('Authorization', `Bearer ${token}`);
    if (options.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    const response = await fetch(path, { ...options, headers });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      logTechnicalError(`API ${path}`, payload.error || response.status);
      throw new Error(safeError(options.errorKind || 'load'));
    }
    return payload;
  }

  async function sha256(file) {
    if (!globalThis.crypto?.subtle) throw new Error('เบราว์เซอร์นี้ไม่รองรับการตรวจสอบ SHA-256');
    const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  }

  function cleanIdentity(value) {
    return String(value || '')
      .normalize('NFKC')
      .trim()
      .replace(/\s+/g, ' ')
      .toLocaleLowerCase('th');
  }

  const SOURCE_META = {
    pea: { label: 'PEA', hint: 'แนวสายไฟ', accept: '.kml,.kmz' },
    ufm: { label: 'UFM', hint: 'แนวสายสื่อสาร · Maxi / MaxiFiber', accept: '.kml,.kmz' },
    road: { label: 'Road', hint: 'เส้นกึ่งกลางถนน', accept: '.kml,.kmz' },
    building: { label: 'Building', hint: 'ขอบเขตอาคาร · Polygon', accept: '.kml,.kmz' },
    mod2: { label: 'Site Facility', hint: 'ชีต Total Site · 1 ไฟล์', accept: '.xlsx' }
  };

  function sourceForDatasetFile(source, fileName) {
    if (source === 'pea' && /(?:^|[_\s-])maxi(?:fiber)?(?:[_\s.-]|$)/i.test(fileName)) return 'ufm';
    return source;
  }

  function sourceLabel(source) { return SOURCE_META[source]?.label || source; }
  function fileExtension(file) { return String(file?.name || '').toLowerCase().split('.').pop(); }
  function validateFile(file, source, queuedNames = []) {
    if (!file || !file.size || file.size > MAX_FILE_BYTES) return 'ไฟล์ว่างหรือใหญ่เกิน 100 MB เลือกไฟล์ที่มีข้อมูลและไม่เกิน 100 MB';
    const extension = fileExtension(file);
    const expected = source === 'mod2' ? 'xlsx' : ['kml', 'kmz'];
    if (![].concat(expected).includes(extension)) return source === 'mod2' ? 'Site Facility รับ .xlsx ครั้งละ 1 ไฟล์' : `เลือกไฟล์ .kml หรือ .kmz สำหรับ ${sourceLabel(source)}`;
    const identity = cleanIdentity(file.name);
    if (queuedNames.includes(identity)) return 'ไฟล์นี้ซ้ำในรายการ → เอาออก';
    return '';
  }

  function datasetNameForFile(file) {
    return String(file?.name || '').normalize('NFKC').trim().replace(/\s+/g, ' ');
  }

  function lineProperties(line) {
    const source = line.sourceMetadata || {};
    return {
      name: line.name || '',
      code: source.code || '',
      original_name: source.originalName || '',
      province: source.province || '',
      measured: source.measured || '',
      calculated: source.calculated || '',
      pole_count: source.poleCount || '',
      cable_type: line.cableType || '',
      type: line.rawType || line.type || '',
      status: line.cableStatus || '',
      core: line.core ?? '',
      diameter_mm: line.diameter ?? '',
      diameter_source: line.diameterSource || '',
      source_file: line.sourceFile || ''
    };
  }

  function linesToFeatures(lines, fileName) {
    const occurrences = new Map();
    return lines.map((line, index) => {
      const properties = lineProperties(line);
      const baseIdentity = cleanIdentity(properties.code || line.name || properties.original_name || `feature-${index + 1}`);
      const occurrence = (occurrences.get(baseIdentity) || 0) + 1;
      occurrences.set(baseIdentity, occurrence);
      return {
        logical_id: `${cleanIdentity(fileName)}::${baseIdentity}::${occurrence}`,
        source_index: index,
        name: String(line.name || properties.original_name || `รายการ ${index + 1}`).slice(0, 500),
        properties,
        geometry: { type: 'LineString', coordinates: line.coords }
      };
    });
  }

  function kmlCoordinateList(value) {
    return String(value || '').trim().split(/\s+/).map(tuple => {
      const [lng, lat] = tuple.split(',').map(Number);
      return [lng, lat];
    }).filter(pair => pair.every(Number.isFinite));
  }

  function buildingFeaturesFromKml(text, fileName) {
    const documentNode = new DOMParser().parseFromString(text, 'application/xml');
    if (documentNode.querySelector('parsererror')) throw new Error('KML ของ Building polygon ไม่ถูกต้อง');
    const features = [];
    for (const [placemarkIndex, placemark] of Array.from(documentNode.getElementsByTagName('Placemark')).entries()) {
      const polygons = Array.from(placemark.getElementsByTagName('Polygon')).map(polygon => {
        const rings = Array.from(polygon.getElementsByTagName('LinearRing'))
          .map(ring => kmlCoordinateList(ring.getElementsByTagName('coordinates')[0]?.textContent))
          .filter(ring => ring.length >= 4);
        return rings;
      }).filter(rings => rings.length);
      if (!polygons.length) continue;
      const name = placemark.getElementsByTagName('name')[0]?.textContent?.trim() || `Building ${placemarkIndex + 1}`;
      features.push({
        logical_id: `${cleanIdentity(fileName)}::building::${placemarkIndex + 1}`,
        source_index: features.length,
        name: name.slice(0, 500),
        properties: { source_file: fileName, reference_type: 'building' },
        geometry: polygons.length === 1
          ? { type: 'Polygon', coordinates: polygons[0] }
          : { type: 'MultiPolygon', coordinates: polygons }
      });
    }
    return features;
  }

  function statusLabel(status) {
    return {
      staging: 'กำลังนำเข้า',
      ready: 'รอตรวจสอบ/เผยแพร่',
      active: 'กำลังใช้งาน',
      archived: 'ประวัติเวอร์ชัน',
      failed: 'นำเข้าไม่สำเร็จ'
    }[status] || status;
  }

  function diffSummary(version) {
    const wrap = el('div', 'data-version-diff');
    const values = [
      ['เพิ่ม', version.newCount, 'is-new'],
      ['เปลี่ยน', version.updatedCount, 'is-updated'],
      ['ลบ', version.removedCount, 'is-removed'],
      ['เหมือนเดิม', version.unchangedCount, 'is-unchanged']
    ];
    for (const [label, value, className] of values) {
      const item = el('span', className);
      item.append(el('small', '', label), el('strong', '', formatNumber(value)));
      wrap.appendChild(item);
    }
    return wrap;
  }

  async function publishVersion(version, dataset, action) {
    if (!canUpdateSource(dataset.source)) {
      context()?.toast('บัญชีนี้ไม่มีสิทธิ์เผยแพร่ชุดข้อมูลนี้', 'error');
      return;
    }
    const versionKey = `${dataset.source}:${version.id}`;
    if (publishInFlight.has(versionKey)) return;
    publishInFlight.add(versionKey);
    if (action) action.disabled = true;
    const rollback = version.status === 'archived';
    const current = dataset.versions.find(item => item.id === dataset.activeVersionId);
    const dialog = el('div', 'admin-data-confirm');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-labelledby', 'admin-data-confirm-title');
    dialog.append(el('h2', '', rollback ? `ยืนยันการย้อนกลับเป็น v${version.versionNo}` : `ยืนยันเผยแพร่ v${version.versionNo}`));
    dialog.querySelector('h2').id = 'admin-data-confirm-title';
    const compare = el('div', 'admin-data-compare');
    const before = current ? current.featureCount : null;
    const after = version.featureCount;
    compare.append(
      el('div', 'admin-data-compare-side', `ก่อน · ${before == null ? 'ยังไม่เคยเผยแพร่' : `${formatNumber(before)} รายการ`}`),
      el('div', 'admin-data-compare-arrow', '→'),
      el('div', 'admin-data-compare-side', `หลัง · ${formatNumber(after)} รายการ`)
    );
    dialog.append(compare);
    dialog.append(diffSummary(version));
    const impact = el('p', version.removedCount > 0 ? 'admin-data-warning' : 'admin-data-confirm-note');
    impact.textContent = version.removedCount > 0
      ? `ผลตรวจตอนนำเข้า: นำออก ${formatNumber(version.removedCount)} รายการ`
      : 'ผลตรวจไม่พบรายการที่เปลี่ยนแปลง';
    dialog.append(impact);
    const actions = el('div', 'admin-data-confirm-actions');
    const cancel = el('button', 'quiet', rollback ? 'ยกเลิก → ประวัติ' : 'ไว้ตรวจภายหลัง');
    const proceed = el('button', 'data-publish-confirm', rollback ? `ยืนยันย้อนกลับเป็น v${version.versionNo}` : `ยืนยันเผยแพร่ v${version.versionNo}`);
    actions.append(cancel, proceed); dialog.append(actions);
    const root = document.getElementById('adminDataList');
    root?.prepend(dialog);
    cancel.focus();
    const close = () => dialog.remove();
    const confirmed = await new Promise(resolve => {
      cancel.addEventListener('click', () => resolve(false), { once: true });
      proceed.addEventListener('click', () => resolve(true), { once: true });
    });
    close();
    try {
      if (!confirmed) return;
      const publishPath = dataset.source === 'mod2'
        ? `/api/admin/mod2/versions/${encodeURIComponent(version.id)}/publish`
        : `/api/admin/data/versions/${encodeURIComponent(version.id)}/publish`;
      await api(publishPath, { method: 'POST', errorKind: 'publish' });
      context().toast(rollback ? 'ย้อนกลับเวอร์ชันเรียบร้อยแล้ว' : 'เผยแพร่ข้อมูลเรียบร้อยแล้ว', 'success');
      await loadDatasets();
    } catch (error) {
      logTechnicalError('publish/rollback', error);
      context().toast(safeError('publish'), 'error');
    } finally {
      publishInFlight.delete(versionKey);
      if (action) action.disabled = false;
    }
  }

  function renderVersion(version, dataset) {
    const card = el('article', `data-version is-${version.status}`);
    const head = el('div', 'data-version-head');
    const title = el('div');
    title.append(
      el('strong', '', `เวอร์ชัน ${version.versionNo}`),
      el('span', `data-status is-${version.status}`, statusLabel(version.status))
    );
    const date = el('time', '', formatDate(version.publishedAt || version.validatedAt || version.createdAt));
    head.append(title, date);
    card.append(head);
    card.append(el('p', 'data-version-meta', `${formatNumber(version.featureCount)} รายการ · ${formatBytes(version.rawSize)}`));
    if (['ready', 'active', 'archived'].includes(version.status)) card.append(diffSummary(version));
    if (version.status === 'failed') card.append(el('p', 'data-version-error', safeError('import')));
    if (version.status === 'ready' || version.status === 'archived') {
      const action = el('button', version.status === 'ready' ? 'data-publish' : 'data-rollback');
      action.type = 'button';
      action.textContent = version.status === 'ready' ? `ตรวจสอบก่อนเผยแพร่ v${version.versionNo}` : `ย้อนกลับเป็น v${version.versionNo}`;
      action.addEventListener('click', () => publishVersion(version, dataset, action));
      card.appendChild(action);
    }
    return card;
  }

  function renderDatasets() {
    const root = document.getElementById('adminDataList');
    if (!root) return;
    root.replaceChildren();
    for (const [source, message] of Object.entries(state.loadErrors)) {
      const error = el('div', 'admin-data-empty');
      error.append(el('strong', '', `${sourceLabel(source)} โหลดไม่สำเร็จ`), el('p', '', message));
      const retry = el('button', 'modal-primary', 'ลองใหม่');
      retry.type = 'button';
      retry.addEventListener('click', () => loadDatasets());
      error.appendChild(retry);
      root.appendChild(error);
    }
    if (!state.datasets.length) {
      const empty = el('div', 'admin-data-empty');
      empty.append(el('strong', '', 'ยังไม่มีประวัติการอัปเดต'), el('p', '', 'อัปโหลดไฟล์เดิมหรือไฟล์ใหม่เพื่อสร้างเวอร์ชันแรก'));
      root.appendChild(empty);
      return;
    }
    const visible = state.datasets.filter(dataset => canUpdateSource(dataset.source) && (() => {
      const text = `${dataset.displayName || ''} ${sourceLabel(dataset.source)}`.toLocaleLowerCase('th');
      return text.includes(state.query.toLocaleLowerCase('th'))
        && (state.filter === 'all' || (state.filter === 'ready' && dataset.versions.some(version => version.status === 'ready')));
    })());
    for (const dataset of visible) {
      const card = el('section', 'admin-dataset-card');
      const head = el('header', 'admin-dataset-head');
      const copy = el('div');
      copy.append(
        el('span', `data-source is-${dataset.source}`, dataset.source.toUpperCase()),
        el('h3', '', dataset.displayName)
      );
      const activeVersion = dataset.versions.find(version => version.id === dataset.activeVersionId);
      head.append(copy, el('span', 'active-version', activeVersion ? `ใช้งาน v${activeVersion.versionNo}` : 'ยังไม่เผยแพร่'));
      const update = el('button', 'data-update', 'อัปเดต');
      update.type = 'button';
      update.setAttribute('aria-label', `อัปเดต ${dataset.displayName}`);
      update.addEventListener('click', () => {
        const input = document.getElementById('adminDataFiles');
        const source = document.getElementById('adminDataSource');
        if (!input || !source) return;
        source.value = dataset.source;
        input.accept = SOURCE_META[dataset.source]?.accept || '.kml,.kmz';
        input.multiple = false;
        input.dataset.updateDatasetId = dataset.id;
        input.click();
      });
      head.append(update);
      card.append(head);
      const versions = el('div', 'data-version-list');
      const active = dataset.versions.filter(version => version.id === dataset.activeVersionId);
      const ready = dataset.versions.filter(version => version.status === 'ready').sort((a, b) => (b.versionNo || 0) - (a.versionNo || 0));
      const history = dataset.versions.filter(version => !active.includes(version) && !ready.includes(version));
      for (const version of [...active, ...ready, ...history]) versions.appendChild(renderVersion(version, dataset));
      card.appendChild(versions);
      root.appendChild(card);
    }
  }

  async function loadDatasets() {
    const root = document.getElementById('adminDataList');
    if (root) root.innerHTML = '<div class="admin-data-loading">กำลังโหลดประวัติข้อมูล…</div>';
    const [managedResult, mod2Result] = await Promise.allSettled([
      canUpdateSource('pea') ? api('/api/admin/data/datasets', { errorKind: 'load' }) : Promise.resolve({ datasets: [] }),
      canUpdateSource('mod2') ? api('/api/admin/mod2/datasets', { errorKind: 'load' }) : Promise.resolve({ datasets: [] })
    ]);
    state.loadErrors = {};
    if (managedResult.status === 'rejected') {
      logTechnicalError('load managed datasets', managedResult.reason);
      state.loadErrors.pea = safeError('load');
    }
    if (mod2Result.status === 'rejected') {
      logTechnicalError('load mod2 datasets', mod2Result.reason);
      state.loadErrors.mod2 = safeError('load');
    }
    state.datasets = [
      ...(managedResult.status === 'fulfilled' ? (managedResult.value.datasets || []) : []),
      ...(mod2Result.status === 'fulfilled' ? (mod2Result.value.datasets || []) : [])
    ];
    renderDatasets();
  }

  function progressRow(file) {
    const row = el('div', 'data-upload-row');
    const copy = el('div');
    copy.append(el('strong', '', file.name), el('small', '', formatBytes(file.size)));
    const status = el('span', 'data-upload-status', 'รอดำเนินการ');
    const bar = el('div', 'data-upload-bar');
    const fill = el('i');
    bar.appendChild(fill);
    row.append(copy, status, bar);
    return {
      row,
      update(text, percent, kind = '') {
        status.textContent = text;
        status.className = `data-upload-status ${kind ? `is-${kind}` : ''}`.trim();
        fill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
      }
    };
  }

  async function markFailed(versionId, message) {
    if (!versionId) return;
    await api(`/api/admin/data/versions/${encodeURIComponent(versionId)}/fail`, {
      method: 'POST',
      body: JSON.stringify({ message: String(message || '').slice(0, 1000) })
    }).catch(() => {});
  }

  function excelColumnIndex(reference) {
    const letters = String(reference || '').match(/^[A-Z]+/i)?.[0]?.toUpperCase() || '';
    return [...letters].reduce((value, letter) => value * 26 + letter.charCodeAt(0) - 64, 0) - 1;
  }

  function excelDate(value) {
    const serial = Number(value);
    if (!Number.isFinite(serial)) {
      const text = String(value || '').trim();
      const parsed = new Date(text);
      return /^\d{4}-\d{2}-\d{2}/.test(text) && !Number.isNaN(parsed.valueOf()) ? text.slice(0, 10) : null;
    }
    const date = new Date(Date.UTC(1899, 11, 30) + Math.round(serial * 86400000));
    return date.toISOString().slice(0, 10);
  }

  async function parseTotalSiteWorkbook(file) {
    if (!window.JSZip) throw new Error('ไม่พบตัวอ่านไฟล์ Excel ของระบบ');
    const zip = await window.JSZip.loadAsync(await file.arrayBuffer());
    const xml = async path => {
      const entry = zip.file(path);
      if (!entry) throw new Error(`โครงสร้าง Excel ไม่ครบ: ${path}`);
      return new DOMParser().parseFromString(await entry.async('string'), 'application/xml');
    };
    const workbook = await xml('xl/workbook.xml');
    const sheetNode = [...workbook.getElementsByTagName('sheet')].find(node => node.getAttribute('name') === 'Total Site');
    if (!sheetNode) throw new Error('ไม่พบ Sheet ชื่อ Total Site');
    const relationId = sheetNode.getAttribute('r:id') || sheetNode.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id');
    const relations = await xml('xl/_rels/workbook.xml.rels');
    const relation = [...relations.getElementsByTagName('Relationship')].find(node => node.getAttribute('Id') === relationId);
    if (!relation) throw new Error('ไม่พบตำแหน่ง Sheet Total Site');
    const target = relation.getAttribute('Target').replace(/^\//, '').replace(/^xl\//, '');
    const sheet = await xml(`xl/${target}`);
    const sharedEntry = zip.file('xl/sharedStrings.xml');
    const shared = sharedEntry ? [...(await xml('xl/sharedStrings.xml')).getElementsByTagName('si')]
      .map(item => [...item.getElementsByTagName('t')].map(node => node.textContent || '').join('')) : [];
    const rows = [...sheet.getElementsByTagName('row')].map(row => {
      const values = [];
      for (const cell of row.getElementsByTagName('c')) {
        const index = excelColumnIndex(cell.getAttribute('r'));
        const type = cell.getAttribute('t');
        const raw = cell.getElementsByTagName('v')[0]?.textContent ?? '';
        values[index] = type === 's' ? shared[Number(raw)] ?? ''
          : type === 'inlineStr' ? [...cell.getElementsByTagName('t')].map(node => node.textContent || '').join('')
          : type === 'b' ? raw === '1' : raw;
      }
      return values;
    });
    if (rows.length < 2) throw new Error('Sheet Total Site ไม่มีข้อมูล');
    const sourceHeaders = rows[0].map(value => String(value ?? '').trim());
    const firstBlank = sourceHeaders.findIndex(header => !header);
    if (firstBlank >= 0 && sourceHeaders.slice(firstBlank + 1).some(Boolean)) {
      throw new Error(`หัวคอลัมน์ Total Site ว่างที่คอลัมน์ ${firstBlank + 1} ก่อนหัวถัดไป`);
    }
    const headers = sourceHeaders.slice(0, 70);
    if (sourceHeaders.length > 70 && sourceHeaders.slice(70).some(Boolean)) {
      throw new Error(`หัวคอลัมน์ Total Site เกิน 70 คอลัมน์ (พบคอลัมน์ ${sourceHeaders.findIndex((_, index) => index >= 70 && sourceHeaders[index]) + 1})`);
    }
    if (headers.length !== 70 || headers.some(header => !header)) {
      throw new Error(`หัวคอลัมน์ Total Site ต้องมี 70 คอลัมน์ที่ไม่ว่าง (พบ ${headers.filter(Boolean).length})`);
    }
    const duplicateHeader = headers.find((header, index) => headers.indexOf(header) !== index);
    if (duplicateHeader) {
      throw new Error(`หัวคอลัมน์ Total Site ซ้ำ: ${duplicateHeader}`);
    }
    if (headers[0] !== 'Site Code') {
      throw new Error(`หัวคอลัมน์ Total Site คอลัมน์ A ต้องเป็น Site Code (พบ ${headers[0] || 'ว่าง'})`);
    }
    const seen = new Set();
    let withoutCoordinates = 0;
    const sites = rows.slice(1).filter(row => row.some(value => String(value ?? '').trim())).map((row, index) => {
      if (row.slice(headers.length).some(value => String(value ?? '').trim())) {
        throw new Error(`แถวข้อมูล ${index + 1}: มีข้อมูลนอก 70 คอลัมน์ของ Total Site`);
      }
      const rawData = Object.fromEntries(headers.map((header, column) => [header, row[column] ?? null]));
      const siteCode = String(row[0] || '').trim();
      if (!siteCode) throw new Error(`แถว ${index + 2}: Site Code ว่าง`);
      if (seen.has(siteCode)) throw new Error(`แถว ${index + 2}: Site Code ${siteCode} ซ้ำ`);
      seen.add(siteCode);
      const latitude = typeof row[11] === 'string' && row[11].trim() ? Number(row[11]) : NaN;
      const longitude = typeof row[12] === 'string' && row[12].trim() ? Number(row[12]) : NaN;
      const validCoordinates = Number.isFinite(latitude) && latitude >= -90 && latitude <= 90
        && Number.isFinite(longitude) && longitude >= -180 && longitude <= 180;
      if (!validCoordinates) withoutCoordinates += 1;
      return {
        source_index: index, site_code: siteCode, site_name: String(row[5] || '').trim(),
        type_of_digit: String(row[3] || '').trim(), site_grade: String(row[4] || '').trim(),
        regional: String(row[6] || '').trim(), uih_area: String(row[7] || '').trim(),
        district: String(row[8] || '').trim(), province: String(row[9] || '').trim(),
        latitude: validCoordinates ? latitude : null, longitude: validCoordinates ? longitude : null,
        customers: Math.max(0, Number.parseInt(row[13] || 0, 10) || 0),
        node_equipment: String(row[33] || '').trim(), owner: String(row[27] || '').trim(),
        opex: Math.max(0, Number(row[21]) || 0),
        contract_expired: row[10] ? excelDate(row[10]) : null,
        sdh_topology: String(row[22] || '').trim(), lsw_topology: String(row[23] || '').trim(),
        dslam_topology: String(row[24] || '').trim(), site_type: String(row[28] || '').trim(),
        raw_data: rawData
      };
    });
    return { sites, withoutCoordinates };
  }

  async function uploadMod2Workbook(file, progress) {
    if (!/\.xlsx$/i.test(file.name)) throw new Error('Site Facility รองรับเฉพาะไฟล์ .xlsx');
    try {
      progress.update('กำลังอ่าน Sheet Total Site…', 8);
      const parsed = await parseTotalSiteWorkbook(file);
      const hash = await sha256(file);
      progress.update(`ตรวจผ่าน ${formatNumber(parsed.sites.length)} sites · ไม่มีพิกัด ${formatNumber(parsed.withoutCoordinates)}`, 20);
      const created = await api('/api/admin/mod2/uploads', { method: 'POST', body: JSON.stringify({
        fileName: file.name, size: file.size, sha256: hash
      }) });
      const versionId = created.version.id;
      if (created.alreadyUploaded !== true) {
        const uploaded = await context().client.storage.from(created.upload.bucket)
          .uploadToSignedUrl(created.upload.path, created.upload.token, file, {
            contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', upsert: false
          });
        if (uploaded.error) throw uploaded.error;
      }
      for (let offset = 0; offset < parsed.sites.length; offset += FEATURE_BATCH_SIZE) {
        const batch = parsed.sites.slice(offset, offset + FEATURE_BATCH_SIZE);
        await api(`/api/admin/mod2/versions/${encodeURIComponent(versionId)}/sites`, {
          method: 'POST', body: JSON.stringify({ sites: batch })
        });
        progress.update(`กำลังนำเข้า ${formatNumber(offset + batch.length)}/${formatNumber(parsed.sites.length)}`,
          30 + ((offset + batch.length) / parsed.sites.length) * 55);
      }
      const completed = await api(`/api/admin/mod2/versions/${encodeURIComponent(versionId)}/complete`, { method: 'POST' });
      const version = completed.version;
      progress.update(`พร้อมตรวจสอบ — เพิ่ม ${formatNumber(version.newCount)} · เปลี่ยน ${formatNumber(version.updatedCount)} · ลบ ${formatNumber(version.removedCount)} · ไม่มีพิกัด ${formatNumber(parsed.withoutCoordinates)}`, 100, 'success');
      return version;
    } catch (error) {
      logTechnicalError('Site Facility upload', error);
      progress.update(safeError('import'), 100, 'error');
      throw error;
    }
  }

  async function uploadFile(file, source, progress) {
    if (source === 'mod2') return uploadMod2Workbook(file, progress);
    if (!/\.(kml|kmz)$/i.test(file.name)) throw new Error('รองรับเฉพาะไฟล์ .kml และ .kmz');
    if (!file.size || file.size > MAX_FILE_BYTES) throw new Error('ไฟล์ต้องมีขนาดไม่เกิน 100 MB');
    let versionId = null;
    try {
      progress.update('กำลังตรวจสอบไฟล์…', 8);
      const hash = await sha256(file);
      progress.update('กำลังสร้าง Staging version…', 18);
      const created = await api('/api/admin/data/uploads', {
        method: 'POST',
        body: JSON.stringify({ source, fileName: file.name, size: file.size, sha256: hash })
      });
      versionId = created.version.id;
      progress.update('กำลังเก็บไฟล์ต้นฉบับ…', 28);
      const uploaded = await context().client.storage
        .from(created.upload.bucket)
        .uploadToSignedUrl(created.upload.path, created.upload.token, file, {
          contentType: file.type || (/\.kmz$/i.test(file.name) ? 'application/vnd.google-earth.kmz' : 'application/vnd.google-earth.kml+xml')
        });
      if (uploaded.error) throw uploaded.error;

      progress.update('กำลังอ่าน KML/KMZ…', 40);
      if (typeof window.readKmlOrKmzText !== 'function' || typeof window.parseKML !== 'function') {
        throw new Error('ไม่พบตัวอ่าน KML/KMZ ของระบบ');
      }
      const text = await window.readKmlOrKmzText(file);
      const lines = source === 'building' ? [] : window.parseKML(text).map(line => ({ ...line, sourceFile: file.name }));
      const features = source === 'building'
        ? buildingFeaturesFromKml(text, file.name)
        : linesToFeatures(lines, file.name).map(feature => ({
          ...feature,
          properties: { ...feature.properties, reference_type: source === 'road' ? 'road' : source }
        }));
      if (!features.length) throw new Error(source === 'building' ? 'ไม่พบ Building polygon ในไฟล์' : 'ไม่พบเส้นทางในไฟล์');
      for (let offset = 0; offset < features.length; offset += FEATURE_BATCH_SIZE) {
        const batch = features.slice(offset, offset + FEATURE_BATCH_SIZE);
        await api(`/api/admin/data/versions/${encodeURIComponent(versionId)}/features`, {
          method: 'POST',
          body: JSON.stringify({ features: batch })
        });
        const ratio = (offset + batch.length) / features.length;
        progress.update(`กำลังนำเข้า ${formatNumber(offset + batch.length)}/${formatNumber(features.length)} รายการ`, 45 + ratio * 40);
      }
      progress.update('กำลังเปรียบเทียบเวอร์ชัน…', 90);
      const completed = await api(`/api/admin/data/versions/${encodeURIComponent(versionId)}/complete`, { method: 'POST' });
      const version = completed.version;
      progress.update(`พร้อมตรวจสอบ — เพิ่ม ${formatNumber(version.newCount)} · เปลี่ยน ${formatNumber(version.updatedCount)} · ลบ ${formatNumber(version.removedCount)}`, 100, 'success');
      return version;
    } catch (error) {
      logTechnicalError('data upload', error);
      await markFailed(versionId, safeError('import'));
      progress.update(safeError('import'), 100, 'error');
      throw error;
    }
  }

  async function startUpload() {
    if (state.busy) return;
    const input = document.getElementById('adminDataFiles');
    const source = document.getElementById('adminDataSource')?.value || '';
    if (!canUpdateSource(source)) {
      context()?.toast('บัญชีนี้ไม่มีสิทธิ์อัปเดตชุดข้อมูลนี้', 'error');
      return;
    }
    const files = Array.from(input?.files || []);
    if (!files.length) {
      context().toast('กรุณาเลือกไฟล์ KML/KMZ อย่างน้อย 1 ไฟล์', 'error');
      return;
    }
    if (source === 'mod2' && files.length !== 1) {
      context().toast('Site Facility อัปโหลดได้ครั้งละ 1 ไฟล์ เพื่อสร้าง 1 เวอร์ชัน', 'error');
      return;
    }
    const queuedNames = [];
    for (const file of files) {
      const error = validateFile(file, source, queuedNames);
      if (error) { context().toast(error, 'error'); return; }
      queuedNames.push(cleanIdentity(file.name));
      const effectiveSource = sourceForDatasetFile(source, file.name);
      if (effectiveSource !== source) {
        context().toast(`ชื่อไฟล์นี้จัดเป็น ${sourceLabel(effectiveSource)} ไม่ใช่ ${sourceLabel(source)} → ใช้ ${sourceLabel(effectiveSource)} หรือเปลี่ยนไฟล์`, 'error');
        return;
      }
      const collision = state.datasets.find(dataset => cleanIdentity(dataset.displayName) === cleanIdentity(datasetNameForFile(file)) && dataset.source === source);
      if (collision && !input.dataset.updateDatasetId) {
        context().toast(`มีชุด ${collision.displayName} แล้ว → กดอัปเดตที่ชุดนี้ หรือเปลี่ยนไฟล์`, 'error');
        return;
      }
      if (input.dataset.updateDatasetId) {
        const target = state.datasets.find(dataset => dataset.id === input.dataset.updateDatasetId);
        if (!target || target.source !== source || cleanIdentity(target.displayName) !== cleanIdentity(datasetNameForFile(file))) {
          context().toast(`ต้องใช้ชื่อ ${target?.displayName || 'ชุดเดิม'} เพื่ออัปเดตชุดนี้ → เปลี่ยนไฟล์ หรือเพิ่มเป็นชุดใหม่`, 'error');
          return;
        }
      }
    }
    const button = document.getElementById('adminDataUpload');
    const progressRoot = document.getElementById('adminDataProgress');
    state.busy = true;
    button.disabled = true;
    progressRoot.replaceChildren();
    let successCount = 0;
    for (const file of files) {
      const progress = progressRow(file);
      progressRoot.appendChild(progress.row);
      try {
        await uploadFile(file, source, progress);
        successCount += 1;
      } catch (_) {
        // Each row already presents a precise recoverable error.
      }
    }
    state.busy = false;
    button.disabled = false;
    input.value = '';
    delete input.dataset.updateDatasetId;
    if (successCount) {
      context().toast(`นำเข้า Staging สำเร็จ ${successCount.toLocaleString('th-TH')} ไฟล์`, 'success');
      await loadDatasets();
    }
  }

  function buildView() {
    const root = el('div', 'admin-data');
    const notice = el('div', 'admin-data-notice');
    notice.append(
      el('strong', '', 'อัปเดตแบบปลอดภัยด้วย Versioning'),
      el('p', '', 'ไฟล์ที่อัปโหลดจะเข้า Staging ก่อน ข้อมูลที่ใช้งานอยู่จะไม่เปลี่ยนจนกว่าจะกดเผยแพร่')
    );

    const picker = el('section', 'admin-data-picker');
    picker.append(el('h2', '', 'เพิ่มชุดใหม่'), el('p', 'admin-data-help', 'เลือกประเภทเพื่อเปิด file picker โดยตรง · ไฟล์ละไม่เกิน 100 MB'));
    const form = el('div', 'admin-data-sources');
    const input = document.createElement('input');
    input.id = 'adminDataFiles';
    input.type = 'file';
    input.multiple = true;
    input.hidden = true;
    root.appendChild(input);
    const source = document.createElement('input'); source.type = 'hidden'; source.id = 'adminDataSource';
    root.appendChild(source);
    for (const [key, meta] of Object.entries(SOURCE_META)) {
      if (!canUpdateSource(key)) continue;
      const button = el('button', 'admin-data-source', `${meta.label} · ${meta.accept.toUpperCase().replaceAll(',', ' / ')}`);
      button.type = 'button'; button.dataset.source = key;
      button.append(el('small', '', meta.hint));
      button.addEventListener('click', () => { source.value = key; input.accept = meta.accept; input.multiple = key !== 'mod2'; input.click(); });
      form.appendChild(button);
    }
    picker.append(form);
    const fileField = el('div', 'admin-data-file-review');
    fileField.setAttribute('aria-live', 'polite');
    input.addEventListener('change', () => {
      fileField.replaceChildren();
      for (const file of Array.from(input.files || [])) fileField.append(el('span', '', `${file.name} · ${formatBytes(file.size)}`));
    });
    const upload = el('button', 'data-upload-button', 'นำเข้าเพื่อตรวจสอบ');
    upload.id = 'adminDataUpload';
    upload.type = 'button';
    upload.addEventListener('click', () => startUpload().catch(error => {
      logTechnicalError('upload', error);
      context().toast(safeError('upload'), 'error');
    }));
    picker.append(fileField, upload);

    const progress = el('div', 'admin-data-progress');
    progress.id = 'adminDataProgress';
    const heading = el('div', 'admin-data-section-title');
    heading.append(el('div', '', 'ประวัติและเวอร์ชันข้อมูล'));
    const search = document.createElement('input'); search.type = 'search'; search.placeholder = 'ค้นหาชุดข้อมูลหรือประเภท'; search.setAttribute('aria-label', 'ค้นหาชุดข้อมูลหรือประเภท');
    const filter = document.createElement('select'); filter.setAttribute('aria-label', 'กรองสถานะ'); filter.innerHTML = '<option value="all">ทุกสถานะ</option><option value="ready">รอตรวจสอบ</option>';
    search.addEventListener('input', () => { state.query = search.value.trim(); renderDatasets(); });
    filter.addEventListener('change', () => { state.filter = filter.value; renderDatasets(); });
    heading.append(search, filter);
    const refresh = el('button', '', 'รีเฟรช');
    refresh.type = 'button';
    refresh.addEventListener('click', () => loadDatasets().catch(error => {
      logTechnicalError('refresh datasets', error);
      context().toast(safeError('load'), 'error');
    }));
    heading.appendChild(refresh);
    const list = el('div', 'admin-data-list');
    list.id = 'adminDataList';
    root.append(notice, picker, progress, heading, list);
    return root;
  }

  async function openAdminData() {
    const auth = context();
    if (!auth?.client || (!canUpdateSource('pea') && !canUpdateSource('mod2'))) {
      auth?.toast('บัญชีนี้ไม่มีสิทธิ์อัปเดตข้อมูล MOD 1', 'error');
      return;
    }
    auth.openModal('จัดการข้อมูล PEA / UFM', 'อัปโหลด ตรวจสอบ เปรียบเทียบ เผยแพร่ และย้อนกลับเวอร์ชัน', buildView(), true);
    const modal = document.querySelector('.app-modal');
    modal?.classList.add('app-modal-data');
    await loadDatasets().catch(error => {
      logTechnicalError('open admin data', error);
      const root = document.getElementById('adminDataList');
      if (root) {
        const error = el('div', 'admin-data-empty');
        error.append(el('strong', '', 'เปิดระบบจัดการข้อมูลไม่ได้'), el('p', '', safeError('load')));
        const retry = el('button', 'modal-primary', 'ลองใหม่');
        retry.type = 'button';
        retry.addEventListener('click', () => loadDatasets());
        error.appendChild(retry);
        root.replaceChildren(error);
      }
    });
  }

  window.permissionOutOpenAdminData = openAdminData;
})();
