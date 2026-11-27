/**
 * 文字起こし → Googleドライブ保存 → Geminiで議事録(Googleドキュメント)作成
 *
 * 【セットアップ】
 * 1. https://script.google.com で「新しいプロジェクト」を作り、このコードを貼り付けて保存
 * 2. 左メニュー「プロジェクトの設定」→「スクリプト プロパティ」に以下を追加
 *      GEMINI_API_KEY : Google AI Studio (https://aistudio.google.com/apikey) で取得したキー
 *      APP_TOKEN      : 好きな合言葉(英数字20文字程度)。アプリ側にも同じものを入力します
 *      FOLDER_ID      : (任意) 保存先フォルダのID。未設定ならマイドライブに「文字起こし議事録」を自動作成
 *      GEMINI_MODEL   : (任意) 未設定なら gemini-flash-latest
 * 3. エディタで関数「setupTest」を選んで実行 → 権限を許可(ドライブ/ドキュメント/外部接続)
 * 4. 「デプロイ」→「新しいデプロイ」→ 種類「ウェブアプリ」
 *      実行ユーザー: 自分 / アクセスできるユーザー: 全員
 *    表示された「ウェブアプリURL」(…/exec)をアプリの設定に入力
 * ※ コードを修正したら「デプロイを管理」→ 編集 → バージョン「新バージョン」で再デプロイ
 */

const PROPS = PropertiesService.getScriptProperties();

function doPost(e) {
  try {
    const req = JSON.parse(e.postData.contents);
    if (!req.token || req.token !== PROPS.getProperty('APP_TOKEN')) {
      return json_({ ok: false, error: '合言葉(APP_TOKEN)が一致しません' });
    }
    const text = String(req.text || '').trim();
    if (!text) return json_({ ok: false, error: '文字起こしが空です' });

    const tz = Session.getScriptTimeZone() || 'Asia/Tokyo';
    const started = req.startedAt ? new Date(req.startedAt) : new Date();
    const stamp = Utilities.formatDate(started, tz, 'yyyy-MM-dd_HHmm');
    const dateLabel = Utilities.formatDate(started, tz, 'yyyy年M月d日 HH:mm');
    const title = String(req.title || '').trim() || '会議';
    const folder = getFolder_();

    // 1) 文字起こしテキストを保存
    const txt = folder.createFile(`${stamp}_${title}_文字起こし.txt`, text, MimeType.PLAIN_TEXT);

    // 2) Geminiで議事録データを生成
    let minutes = null, aiError = '';
    if (req.summarize !== false) {
      try { minutes = summarize_(title, dateLabel, text); }
      catch (err) { aiError = String(err.message || err); }
    }

    // 3) Googleドキュメントで議事録を作成
    const doc = buildDoc_(`${stamp}_${title}_議事録`, title, dateLabel, minutes, aiError, text, txt.getUrl());
    DriveApp.getFileById(doc.getId()).moveTo(folder);

    return json_({ ok: true, txtUrl: txt.getUrl(), docUrl: doc.getUrl(), aiError });
  } catch (err) {
    return json_({ ok: false, error: String(err.message || err) });
  }
}

function doGet() {
  return json_({ ok: true, message: '文字起こし議事録サーバーは動作中です' });
}

function getFolder_() {
  const id = PROPS.getProperty('FOLDER_ID');
  if (id) return DriveApp.getFolderById(id);
  const name = '文字起こし議事録';
  const it = DriveApp.getFoldersByName(name);
  const f = it.hasNext() ? it.next() : DriveApp.createFolder(name);
  PROPS.setProperty('FOLDER_ID', f.getId());
  return f;
}

function summarize_(title, dateLabel, text) {
  const key = PROPS.getProperty('GEMINI_API_KEY');
  if (!key) throw new Error('GEMINI_API_KEY が未設定です');
  const model = PROPS.getProperty('GEMINI_MODEL') || 'gemini-flash-latest';

  const prompt = [
    'あなたは議事録作成の担当者です。以下は音声認識による会議の文字起こしです。',
    '誤認識や言い直しを文脈から補正し、日本語の議事録を作成してください。',
    '文字起こしにない事実は作らないこと。不明な項目は空配列または空文字にすること。',
    `会議名: ${title}`, `日時: ${dateLabel}`,
    '--- 文字起こし ---', text,
  ].join('\n');

  const schema = {
    type: 'OBJECT',
    properties: {
      summary:   { type: 'STRING', description: '会議全体の要約(3〜5文)' },
      attendees: { type: 'ARRAY', items: { type: 'STRING' }, description: '発言から分かる参加者' },
      topics: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            heading: { type: 'STRING' },
            points:  { type: 'ARRAY', items: { type: 'STRING' } },
          },
          required: ['heading', 'points'],
        },
      },
      decisions: { type: 'ARRAY', items: { type: 'STRING' } },
      actionItems: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: { task: { type: 'STRING' }, owner: { type: 'STRING' }, due: { type: 'STRING' } },
          required: ['task'],
        },
      },
      nextMeeting: { type: 'STRING' },
    },
    required: ['summary', 'topics', 'decisions', 'actionItems'],
  };

  const res = UrlFetchApp.fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-goog-api-key': key },
      muteHttpExceptions: true,
      payload: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json', responseSchema: schema, temperature: 0.2 },
      }),
    }
  );
  if (res.getResponseCode() !== 200) {
    throw new Error(`Gemini API エラー ${res.getResponseCode()}: ${res.getContentText().slice(0, 300)}`);
  }
  const body = JSON.parse(res.getContentText());
  const out = body.candidates && body.candidates[0] && body.candidates[0].content.parts.map(p => p.text || '').join('');
  if (!out) throw new Error('Geminiから応答がありませんでした');
  return JSON.parse(out);
}

function buildDoc_(fileName, title, dateLabel, m, aiError, transcript, txtUrl) {
  const doc = DocumentApp.create(fileName);
  const b = doc.getBody();
  b.clear();
  b.appendParagraph(`議事録：${title}`).setHeading(DocumentApp.ParagraphHeading.TITLE);
  b.appendParagraph(`日時：${dateLabel}`);
  if (m && m.attendees && m.attendees.length) b.appendParagraph(`参加者：${m.attendees.join('、')}`);

  const h = t => b.appendParagraph(t).setHeading(DocumentApp.ParagraphHeading.HEADING1);
  const list = items => items.forEach(s => b.appendListItem(s).setGlyphType(DocumentApp.GlyphType.BULLET));

  if (m) {
    h('要約');
    b.appendParagraph(m.summary || '');

    if (m.topics && m.topics.length) {
      h('議題と内容');
      m.topics.forEach(t => {
        b.appendParagraph(t.heading).setHeading(DocumentApp.ParagraphHeading.HEADING2);
        list(t.points || []);
      });
    }

    h('決定事項');
    if (m.decisions && m.decisions.length) list(m.decisions); else b.appendParagraph('なし');

    h('ToDo');
    if (m.actionItems && m.actionItems.length) {
      const rows = [['内容', '担当', '期限']].concat(
        m.actionItems.map(a => [a.task || '', a.owner || '', a.due || ''])
      );
      const table = b.appendTable(rows);
      const head = table.getRow(0);
      for (let i = 0; i < head.getNumCells(); i++) head.getCell(i).editAsText().setBold(true);
    } else {
      b.appendParagraph('なし');
    }

    if (m.nextMeeting) { h('次回'); b.appendParagraph(m.nextMeeting); }
  } else {
    h('要約');
    b.appendParagraph(aiError ? `自動要約できませんでした：${aiError}` : '（要約なし）');
  }

  h('文字起こし全文');
  b.appendParagraph('元のテキストファイル').setLinkUrl(txtUrl);
  transcript.split('\n').forEach(line => b.appendParagraph(line).setFontSize(9));

  doc.saveAndClose();
  return doc;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/** 初回の権限許可と動作確認用。エディタから実行してください */
function setupTest() {
  const folder = getFolder_();
  Logger.log('保存先フォルダ: ' + folder.getUrl());
  const m = summarize_('テスト会議', '今日', 'Aさん：来週までに資料を作ります。Bさん：では金曜に確認しましょう。');
  Logger.log(JSON.stringify(m, null, 2));
}
