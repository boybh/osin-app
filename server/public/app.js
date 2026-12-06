const $ = id => document.getElementById(id);
let session, creator, file, objectUrl, activeJob, timer, uploading = false;
function notice(text) { $('notice').textContent = text; }
async function api(url, method = 'GET', data, headers = {}) {
  const opts = { method, headers: { ...headers } };
  if (method !== 'GET') opts.headers['x-csrf-token'] = session.csrf;
  if (data instanceof Blob) opts.body = data;
  else if (data !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(data); }
  const res = await fetch(url, opts);
  const result = await res.json();
  if (!res.ok) throw new Error(result.error || 'Không thể xử lý yêu cầu.');
  return result;
}
function settings() {
  const commercial = $('commercial').checked, branded = commercial && $('branded').checked;
  $('commercialOptions').hidden = !commercial;
  if (!commercial) { $('ownBrand').checked = false; $('branded').checked = false; }
  $('brandLabel').textContent = branded ? 'Video sẽ có nhãn Paid partnership. Không thể chọn Chỉ mình tôi.' :
    $('ownBrand').checked ? 'Video sẽ có nhãn Promotional content.' : '';
  $('brandConsent').hidden = !branded;
  for (const option of $('privacy').options) if (option.value === 'SELF_ONLY') option.disabled = branded;
  if (branded && $('privacy').value === 'SELF_ONLY') $('privacy').value = '';
  $('publish').disabled = uploading || !file || !creator || !$('privacy').value || !$('consent').checked ||
    (commercial && !$('ownBrand').checked && !$('branded').checked);
}
async function load() {
  try {
    session = await api('/api/session');
    $('connect').hidden = session.connected;
    $('disconnect').hidden = !session.connected;
    if (!session.configured) notice('Máy chủ chưa được cấu hình TikTok. Nút kết nối sẽ hoạt động sau khi thiết lập thông tin app.');
    if (new URLSearchParams(location.search).get('auth') === 'denied') notice('Bạn đã hủy cấp quyền TikTok. Có thể kết nối lại khi sẵn sàng.');
    if (!session.connected) return;
    creator = await api('/api/creator');
    $('accountName').textContent = creator.creator_nickname || creator.creator_username;
    $('accountNote').textContent = 'Video sẽ được gửi tới @' + creator.creator_username;
    const labels = { PUBLIC_TO_EVERYONE: 'Mọi người', MUTUAL_FOLLOW_FRIENDS: 'Bạn bè', FOLLOWER_OF_CREATOR: 'Người theo dõi', SELF_ONLY: 'Chỉ mình tôi' };
    $('privacy').replaceChildren(new Option('Chọn quyền riêng tư', ''));
    for (const value of creator.privacy_level_options) $('privacy').add(new Option(labels[value] || value, value));
    $('privateNote').textContent = session.privateOnly ? 'App đang thử trước audit: TikTok chỉ cho phép Chỉ mình tôi.' : '';
    for (const [control, flag] of [['allowComment','comment_disabled'],['allowDuet','duet_disabled'],['allowStitch','stitch_disabled']]) {
      $(control).disabled = Boolean(creator[flag]); $(control).checked = false;
    }
    $('editor').disabled = false; settings();
  } catch (e) { notice(e.message); }
}
$('connect').onclick = async () => {
  $('connect').disabled = true;
  try { location.assign((await api('/auth/start', 'POST', {})).url); }
  catch (e) { notice(e.message); $('connect').disabled = false; }
};
$('disconnect').onclick = async () => {
  if (!confirm('Ngắt kết nối OSIN khỏi tài khoản TikTok này?')) return;
  try { await api('/api/disconnect', 'POST', {}); location.assign('/'); } catch (e) { notice(e.message); }
};
$('video').onchange = async () => {
  file = undefined; settings();
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  const candidate = $('video').files[0];
  $('preview').hidden = true; $('fileInfo').textContent = '';
  if (!candidate) return;
  if (candidate.size > session.maxBytes || candidate.size === 0) return notice('Chọn video có dung lượng từ 1 byte đến 512 MB.');
  objectUrl = URL.createObjectURL(candidate);
  const video = $('preview');
  video.src = objectUrl; video.hidden = false;
  video.onloadedmetadata = () => {
    const duration = video.duration;
    if (!Number.isFinite(duration) || duration <= 0 || duration > creator.max_video_post_duration_sec) {
      notice('Video phải dài tối đa ' + creator.max_video_post_duration_sec + ' giây.'); return;
    }
    if (video.videoWidth < 360 || video.videoHeight < 360 || video.videoWidth > 4096 || video.videoHeight > 4096) {
      notice('Mỗi chiều video phải từ 360 đến 4096 pixel.'); return;
    }
    file = candidate;
    $('fileInfo').textContent = candidate.name + ' · ' + (candidate.size / 1048576).toFixed(1) + ' MB · ' + Math.round(duration) + ' giây';
    notice(''); settings();
  };
  video.onerror = () => notice('Trình duyệt không đọc được video. Hãy thử MP4 dùng codec H.264.');
};
for (const id of ['privacy','commercial','ownBrand','branded','consent']) $(id).onchange = settings;
async function checkStatus() {
  if (!activeJob) return;
  clearTimeout(timer);
  try {
    const data = await api('/api/posts/' + activeJob);
    const labels = { PROCESSING_UPLOAD: 'Đang nhận video', PROCESSING_DOWNLOAD: 'Đang tải video', PUBLISH_COMPLETE: 'TikTok xác nhận đã đăng video', FAILED: 'TikTok không thể đăng video' };
    $('jobStatus').textContent = (labels[data.status] || data.status) + (data.fail_reason ? ': ' + data.fail_reason : '');
    if (!['PUBLISH_COMPLETE','FAILED'].includes(data.status)) timer = setTimeout(checkStatus, 10000);
    else { $('newPost').hidden = false; uploading = false; }
  } catch (e) { $('jobStatus').textContent = e.message + ' Bạn có thể bấm kiểm tra lại.'; }
}
$('checkStatus').onclick = checkStatus;
$('newPost').onclick = () => location.reload();
$('postForm').onsubmit = async event => {
  event.preventDefault();
  if (uploading || !file) return;
  if (!confirm('Đăng video "' + file.name + '" lên @' + creator.creator_username + ' với quyền xem "' +
    $('privacy').selectedOptions[0].text + '"?')) return;
  uploading = true; settings(); $('editor').disabled = true; $('disconnect').disabled = true; notice('');
  $('job').hidden = false; $('progress').value = 0; $('jobStatus').textContent = 'Đang kiểm tra tài khoản và chuẩn bị bài đăng…';
  try {
    const input = { size: file.size, mime: file.type || (/\.mov$/i.test(file.name) ? 'video/quicktime' : 'video/mp4'),
      duration: $('preview').duration, title: $('title').value, privacy: $('privacy').value, consent: $('consent').checked,
      commercial: $('commercial').checked, ownBrand: $('ownBrand').checked, branded: $('branded').checked, ai: $('ai').checked,
      allowComment: $('allowComment').checked, allowDuet: $('allowDuet').checked, allowStitch: $('allowStitch').checked };
    const task = await api('/api/posts', 'POST', input); activeJob = task.id;
    for (let i = 0; i < task.total_chunk_count; i++) {
      const start = i * task.chunk_size;
      const end = i === task.total_chunk_count - 1 ? file.size : start + task.chunk_size;
      await api('/api/posts/' + task.id + '/chunk', 'PUT', file.slice(start, end, input.mime),
        { 'Content-Type': input.mime, 'x-offset': String(start) });
      $('progress').value = Math.round(end / file.size * 100);
      $('jobStatus').textContent = 'Đã tải lên ' + $('progress').value + '%.';
    }
    $('jobStatus').textContent = 'Video đã tải xong. TikTok có thể mất vài phút để xử lý.';
    timer = setTimeout(checkStatus, 10000);
  } catch (e) {
    notice(e.message);
    if (!activeJob) { uploading = false; $('editor').disabled = false; $('disconnect').disabled = false; settings(); }
    else $('jobStatus').textContent = 'Chưa xác định kết quả. Kiểm tra trạng thái trước khi tạo bài đăng khác.';
  }
};
window.addEventListener('pagehide', () => { clearTimeout(timer); if (objectUrl) URL.revokeObjectURL(objectUrl); });
load();
