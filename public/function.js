// Initial state
document.getElementById('mainContent').classList.add('lg:ml-72');

let sidebarOpen = true;
let mobileOpen = false;

function toggleSubmenu(btn) {
  const submenu = btn.nextElementSibling;
  const icon = btn.querySelector('i:last-child');
  document.querySelectorAll('.submenu').forEach(s => {
    if (s !== submenu) s.classList.remove('submenu-open');
  });
  submenu.classList.toggle('submenu-open');
  icon.classList.toggle('rotate-180');
}

function toggleDesktopSidebar() {
  const sidebar = document.getElementById('desktopSidebar');
  const mainContent = document.getElementById('mainContent');
  sidebarOpen = !sidebarOpen;

  if (sidebarOpen) {
    sidebar.classList.remove('-translate-x-full');
    sidebar.classList.add('translate-x-0');
    mainContent.classList.add('lg:ml-72');
  } else {
    sidebar.classList.add('-translate-x-full');
    sidebar.classList.remove('translate-x-0');
    mainContent.classList.remove('lg:ml-72');
  }
}

function toggleMobileMenu() {
  mobileOpen = !mobileOpen;
  document.getElementById('mobileOverlay').classList.toggle('hidden', !mobileOpen);
}

function closeMobileMenu(e) {
  if (e.target.id === 'mobileOverlay') toggleMobileMenu();
}

function toggleMobileSubmenu(btn) {
  const submenu = btn.nextElementSibling;
  const icon = btn.querySelector('i:last-child');
  document.querySelectorAll('.mobile-submenu').forEach(s => {
    if (s !== submenu) s.classList.add('hidden');
  });
  submenu.classList.toggle('hidden');
  if (icon) icon.classList.toggle('rotate-180');
}

function showLoginModal() {
  document.getElementById('loginModal').classList.remove('hidden');
}

function hideLoginModal() {
  document.getElementById('loginModal').classList.add('hidden');
}

async function showAboutPopup() {
  const content = document.getElementById('aboutContent');
  try {
    const res = await fetch('about.txt');
    let text = await res.text();
    text = text
      .replace(/^# (.*$)/gm, '<h1 class="text-3xl font-bold mt-8 mb-4">$1</h1>')
      .replace(/^## (.*$)/gm, '<h2 class="text-2xl font-bold mt-7 mb-3">$1</h2>')
      .replace(/^### (.*$)/gm, '<strong class="text-xl block mt-5 mb-2">$1</strong>')
      .replace(/\n\n/g, '<br><br>');
    content.innerHTML = text;
  } catch(e) {
    content.innerHTML = "<p class='text-white'>Could not load content.</p>";
  }
  document.getElementById('aboutPopup').classList.remove('hidden');
}

function hideAboutPopup() {
  document.getElementById('aboutPopup').classList.add('hidden');
}

async function showCompetitionsPopup() {
  const content = document.getElementById('competitionsContent');
  try {
    const res = await fetch('competitions.txt');
    let text = await res.text();
    text = text
      .replace(/^# (.*$)/gm, '<h1 class="text-3xl font-bold mt-8 mb-4">$1</h1>')
      .replace(/^## (.*$)/gm, '<h2 class="text-2xl font-bold mt-7 mb-3">$1</h2>')
      .replace(/^### (.*$)/gm, '<strong class="text-xl block mt-5 mb-2">$1</strong>')
      .replace(/\n\n/g, '<br><br>');
    content.innerHTML = text;
  } catch(e) {
    content.innerHTML = "<p class='text-white'>Could not load content.</p>";
  }
  document.getElementById('competitionsPopup').classList.remove('hidden');
}

function hideCompetitionsPopup() {
  document.getElementById('competitionsPopup').classList.add('hidden');
}

let animationIndex = 0;
const animations = [
  { style: "text-5xl", text: "SIMCC 2026 Mathematics Olympiad" },
  { style: "text-4xl scale-110", text: "Are You Ready to Compete?" },
  { style: "text-5xl", text: "Global Stage Awaits" },
  { style: "text-4xl", text: "Master Mathematics" },
  { style: "text-5xl", text: "Join The Elite" }
];

function cycleAnimation() {
  animationIndex = (animationIndex + 1) % animations.length;
  const textEl = document.getElementById('dynamicText');
  textEl.className = `animated-text ${animations[animationIndex].style}`;
  textEl.textContent = animations[animationIndex].text;
}

async function login(type) {
  const usernameOrEmail = document.getElementById('username')?.value.trim();
  const password = document.getElementById('password')?.value;

  if (!usernameOrEmail || !password) {
    alert("Username/Email and password are required!");
    return;
  }

  try {
    const response = await fetch('/api/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ 
        username: usernameOrEmail,
        password, 
        type 
      })
    });

    const data = await response.json();

    if (!response.ok) {
      alert(data.msg || 'Login failed');
      return;
    }

    // Save token and user info
    localStorage.setItem('token', data.token);
    localStorage.setItem('user', JSON.stringify(data.user));

    // Super admin, admin, moderator → admin.html (moderators: AI messages only, no train)
    const r = String(data.user.role || '').toLowerCase();
    if (r === 'super_admin' || r === 'admin' || r === 'moderator') {
      window.location.href = 'admin.html';
    } else {
      window.location.href = 'dashboard.html';
    }

  } catch (error) {
    console.error('Login error:', error);
    alert("Connection error. Please check your server.");
  }
}

// Earthquake Word Assembly Animation
let currentIndex = 0;
const heroTexts = [
  "SIMCC 2026 Mathematics Olympiad",
  "Are You Ready to Compete?",
  "Global Stage Awaits You",
  "Master Mathematics Today",
  "Join The Elite Mathematicians"
];

const dynamicText = document.getElementById('dynamicText');

function createWordSpans(text) {
  dynamicText.innerHTML = '';
  dynamicText.className = 'animated-text word-assembly';
  const words = text.split(' ');
  words.forEach((word, i) => {
    const span = document.createElement('span');
    span.textContent = word;
    if (i < words.length - 1) span.textContent += ' ';
    dynamicText.appendChild(span);
  });
}

function playAssemblyAnimation() {
  createWordSpans(heroTexts[currentIndex]);
  const spans = dynamicText.querySelectorAll('span');
  spans.forEach((span, i) => {
    setTimeout(() => {
      span.classList.add('visible');
    }, i * 120);
  });

  setTimeout(() => {
    dynamicText.classList.add('shake');
    setTimeout(() => dynamicText.classList.remove('shake'), 900);
  }, spans.length * 120 + 400);
}

function cycleHeroText() {
  currentIndex = (currentIndex + 1) % heroTexts.length;
  playAssemblyAnimation();
}

setInterval(cycleHeroText, 5000);
playAssemblyAnimation();

dynamicText.parentElement.addEventListener('click', cycleHeroText);

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    hideLoginModal();
    hideAboutPopup();
    hideCompetitionsPopup();
    if (!document.getElementById('mobileOverlay').classList.contains('hidden')) toggleMobileMenu();
  }
});




function initLogoStage() {
  const container = document.getElementById('orbitContainer');

  const logos = [
    'brand/NOA.png',
    'brand/simcclogo.png',
    'brand/logo1.png',
    'brand/logo2.png',
    'brand/logo3.png',
    'brand/logo4.png',
    'brand/logo5.png',
    'brand/logo6.png',
    'brand/logo7.png',
    'brand/logo8.png',
    'brand/logo9.png',
    'brand/logo10.png'
  ];

  const positions = [
    { x: -118, y: 14, scale: 0.58, z: 20, cls: 'is-back' },
    { x: -74, y: 4, scale: 0.88, z: 45, cls: 'is-mid' },
    { x: 0, y: 0, scale: 1.35, z: 90, cls: 'is-center' },
    { x: 74, y: 4, scale: 0.88, z: 45, cls: 'is-mid' },
    { x: 118, y: 14, scale: 0.58, z: 20, cls: 'is-back' }
  ];

  const center = document.createElement('div');
  center.className = 'center-logo';
  center.innerHTML = `<img src="${logos[0]}" alt="NOA Logo">`;
  container.appendChild(center);

  const stage = document.createElement('div');
  stage.className = 'orbit-stage';
  container.appendChild(stage);

  let queue = [logos[1], logos[2], logos[3], logos[4], logos[5]];
  let idx = 5;
  let animating = false;

  function render(initial = true) {
    stage.innerHTML = '';
    for (let i = 0; i < 5; i++) {
      const src = queue[i];
      const p = positions[i];
      const item = document.createElement('div');
      item.className = `orbit-logo ${p.cls}`;
      item.innerHTML = `<img src="${src}" alt="Logo">`;
      item.style.opacity = i === 2 ? '1' : '0.92';
      item.style.transform = `translate(-50%, -50%) translate3d(${p.x}px, ${p.y}px, ${p.z}px) scale(${p.scale})`;
      item.style.transition = initial ? 'none' : 'transform 0.85s cubic-bezier(.22,1,.36,1), opacity 0.85s ease, filter 0.85s ease';
      stage.appendChild(item);
    }
  }

  function vibrate(el) {
    if (!el) return;
    el.classList.remove('vibrate-hit');
    void el.offsetWidth;
    el.classList.add('vibrate-hit');
    setTimeout(() => el.classList.remove('vibrate-hit'), 260);
  }

  function popFront(el) {
    if (!el) return;
    el.style.zIndex = '999';
    setTimeout(() => {
      el.style.zIndex = '';
    }, 220);
  }

  function shift() {
    if (animating) return;
    animating = true;

    const items = [...stage.querySelectorAll('.orbit-logo')];
    const middle = items[2];
    const leaving = items[0];

    if (leaving) leaving.classList.add('leaving');

    if (middle) {
      vibrate(middle);
      popFront(middle);
    }

    for (let i = 0; i < items.length - 1; i++) {
      const nextPos = positions[i];
      const target = items[i + 1];
      target.style.opacity = i === 1 ? '1' : '0.92';
      target.className = `orbit-logo ${nextPos.cls}`;
      target.style.transform = `translate(-50%, -50%) translate3d(${nextPos.x}px, ${nextPos.y}px, ${nextPos.z}px) scale(${nextPos.scale})`;
    }

    const incomingSrc = logos[idx % logos.length];
    idx++;

    const incoming = document.createElement('div');
    incoming.className = 'orbit-logo entering is-back';
    incoming.innerHTML = `<img src="${incomingSrc}" alt="Logo">`;
    incoming.style.opacity = '0';
    incoming.style.transform = 'translate(-50%, -50%) translate3d(0px, -140px, 0px) scale(0.35)';
    stage.appendChild(incoming);

    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        incoming.style.transition = 'transform 0.85s cubic-bezier(.22,1,.36,1), opacity 0.85s ease, filter 0.85s ease';
        incoming.style.opacity = '0.92';
        incoming.style.transform = `translate(-50%, -50%) translate3d(${positions[4].x}px, ${positions[4].y}px, ${positions[4].z}px) scale(${positions[4].scale})`;

        setTimeout(() => {
          incoming.style.zIndex = '1000';
          incoming.style.transform = `translate(-50%, -50%) translate3d(${positions[2].x}px, ${positions[2].y}px, ${positions[2].z}px) scale(${positions[2].scale + 0.16})`;
          vibrate(incoming);
          popFront(incoming);
        }, 150);
      });
    });

    setTimeout(() => {
      queue = queue.slice(1);
      queue.push(incomingSrc);
      render(false);
      animating = false;
    }, 900);
  }

  render(true);
  setInterval(shift, 2200);
}

// === FAST INDEPENDENT SUBTEXT ANIMATION ===
const subtext = document.getElementById('dynamicSubtext');
const subTexts = [
  "Are You Ready?",
  "Join The Challenge",
  "Be Part of History",
  "Unlock Your Potential",
  "The Future Awaits"
];

let subIndex = 0;

function animateSubtext() {
  subtext.classList.remove('flip');
  
  // Force reflow
  void subtext.offsetWidth;
  
  subtext.textContent = subTexts[subIndex];
  subtext.classList.add('flip');
  
  subIndex = (subIndex + 1) % subTexts.length;
}

// Run subtext animation faster (every 2.8 seconds)
setInterval(animateSubtext, 2800);

// Initial animation
setTimeout(() => {
  animateSubtext();
}, 800);

document.addEventListener('DOMContentLoaded', initLogoStage);


// Register Flow Functions
function showRegisterModal() {
  document.getElementById('registerModal').classList.remove('hidden');
}

function hideRegisterModal() {
  document.getElementById('registerModal').classList.add('hidden');
}

function showStudentForm() {
  hideRegisterModal();
  document.getElementById('studentFormModal').classList.remove('hidden');
}

function showAdminForm() {
  hideRegisterModal();
  document.getElementById('adminFormModal').classList.remove('hidden');
}

// Student Flow
function showCourseSelection() {
  const courses = ["Mathematics", "English Language", "Basic Science", "Computer", 
                   "Chemistry", "Physics", "Social Studies", "Technology"];
  
  let html = '';
  courses.forEach(course => {
    html += `
      <label class="flex items-center gap-3 cursor-pointer">
        <input type="checkbox" class="course-check w-5 h-5 accent-[#19A975]">
        <span>${course}</span>
      </label>`;
  });
  document.getElementById('courseList').innerHTML = html;
  
  document.getElementById('studentFormModal').classList.add('hidden');
  document.getElementById('courseModal').classList.remove('hidden');
}

// Show Course Selection
function showCourseSelection() {
  const courses = ["Mathematics", "English Language", "Basic Science", "Computer", 
                   "Chemistry", "Physics", "Social Studies", "Technology"];
  
  let html = '';
  courses.forEach(course => {
    html += `
      <label class="flex items-center gap-3 cursor-pointer p-3 hover:bg-gray-50 rounded-2xl">
        <input type="checkbox" class="course-check w-5 h-5 accent-[#19A975]">
        <span class="font-medium">${course}</span>
      </label>`;
  });
  
  document.getElementById('courseList').innerHTML = html;
  
  document.getElementById('studentFormModal').classList.add('hidden');
  document.getElementById('courseModal').classList.remove('hidden');
}

// Final Student Registration
async function completeStudentRegistration() {
  const name = document.getElementById('s_name').value.trim();
  const email = document.getElementById('s_email').value.trim();
  const username = document.getElementById('s_username').value.trim();
  const password = document.getElementById('s_password').value;
  const confirmPassword = document.getElementById('s_confirm_password').value;
  const school = document.getElementById('s_school').value.trim();
  const grade = document.getElementById('s_grade').value;

  // Validation
  if (!username || !password || !email) {
    alert("Username, Password and Email are required!");
    return;
  }
  if (password !== confirmPassword) {
    alert("Passwords do not match!");
    return;
  }
  if (password.length < 6) {
    alert("Password must be at least 6 characters long!");
    return;
  }

  const payload = {
    username: username,
    password: password,
    name: name,
    email: email,
    school: school || "Not specified",
    grade: grade || ""
  };

  try {
    const res = await fetch('/api/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const data = await res.json();

    if (res.ok) {
      alert(`✅ Account created successfully!\nYou are in ${grade}`);
      document.getElementById('courseModal').classList.add('hidden');
      window.location.href = 'dashboard.html';
    } else {
      alert(data.msg || "Registration failed");
    }
  } catch (err) {
    console.error(err);
    alert("Connection error. Please check your server.");
  }
}


// ----- Post share link + print-with-image (keeps all existing post UI) -----
function getPostShareLink(postId) {
  const path = (window.location.pathname || '/index.html').split('?')[0].split('#')[0] || '/index.html';
  return window.location.origin + path + '?post=' + encodeURIComponent(postId) + '#post-' + postId;
}

function copyPostLink(postId, btn) {
  const url = getPostShareLink(postId);
  const done = () => { if (btn) btn.innerHTML = '<i class="fas fa-check"></i> Copied!'; };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(url).then(done).catch(() => { prompt('Copy this post link:', url); done(); });
  } else {
    prompt('Copy this post link:', url);
    done();
  }
}

async function printPostDocument(postId) {
  try {
    const res = await fetch('/api/posts');
    const posts = await res.json();
    const list = Array.isArray(posts) ? posts : (posts.posts || []);
    const post = list.find(p => String(p.id) === String(postId));
    if (!post) { alert('Post not found'); return; }
    const share = getPostShareLink(post.id);
    const imgHtml = post.image
      ? '<img src="' + post.image + '" alt="" style="width:100%;max-height:360px;object-fit:cover;border-radius:12px;margin:0 0 24px">'
      : '';
    const bodyParas = String(post.content || '').split(/\n\n+/).map(function (p) {
      return '<p style="margin:0 0 16px;line-height:1.7">' + String(p).replace(/</g, '&lt;') + '</p>';
    }).join('');
    const w = window.open('', '_blank', 'width=900,height=1000');
    if (!w) { alert('Please allow pop-ups to print this post.'); return; }
    w.document.write(
      '<!DOCTYPE html><html><head><title>' + String(post.title || 'Post').replace(/</g, '') + '</title>' +
      '<style>body{font-family:Georgia,serif;color:#0f172a;max-width:720px;margin:32px auto;padding:0 20px}' +
      'h1{font-size:28px;margin:0 0 8px}.meta{color:#64748b;font-size:13px;margin-bottom:20px}' +
      '.excerpt{border-left:4px solid #19A975;padding-left:16px;color:#475569;font-size:17px;margin-bottom:24px}' +
      '.foot{margin-top:32px;padding-top:16px;border-top:1px solid #e2e8f0;font-size:12px;color:#94a3b8}' +
      '@media print{body{margin:0}}</style></head><body>' +
      imgHtml +
      '<h1>' + String(post.title || '').replace(/</g, '&lt;') + '</h1>' +
      '<div class="meta">' + String(post.date || '') + ' · ' + String(post.author || '') + '</div>' +
      '<div class="excerpt">' + String(post.excerpt || '').replace(/</g, '&lt;') + '</div>' +
      bodyParas +
      '<div class="foot">Nigeria Olympiad Academy · ' + share.replace(/</g, '') + '</div>' +
      '<script>window.onload=function(){window.print()}<\/script></body></html>'
    );
    w.document.close();
  } catch (e) {
    console.error(e);
    alert('Could not prepare print document.');
  }
}



// ===================== CONTINUOUS POSTS MARQUEE =====================
function buildNoaPostMarquee(posts) {
  const root = document.getElementById('noaPostMarquee');
  const track = document.getElementById('noaPostMarqueeTrack');
  if (!root || !track) return;

  if (!posts || !posts.length) {
    root.classList.add('hidden');
    track.innerHTML = '';
    return;
  }

  root.classList.remove('hidden');
  const list = posts.slice(0, 16);

  function pill(post) {
    const id = String(post.id).replace(/'/g, "\\'");
    const title = String(post.title || 'Update').replace(/</g, '&lt;');
    const date = String(post.date || '').replace(/</g, '&lt;');
    const thumb = post.image
      ? '<img class="noa-post-marquee-thumb" src="' + post.image + '" alt="">'
      : '<span class="noa-post-marquee-thumb-fallback"><i class="fas fa-newspaper"></i></span>';
    return (
      '<button type="button" class="noa-post-marquee-item" onclick="goToPostFromMarquee(\'' + id + '\')">' +
        thumb +
        '<span class="noa-post-marquee-dot"></span>' +
        (date ? '<span class="noa-post-marquee-date">' + date + '</span>' : '') +
        '<span class="noa-post-marquee-title">' + title + '</span>' +
        '<span class="noa-post-marquee-go"><i class="fas fa-arrow-right"></i></span>' +
      '</button>'
    );
  }

  // Duplicate list for seamless infinite scroll (translateX -50%)
  const htmlItems = list.map(pill).join('');
  track.innerHTML = htmlItems + htmlItems;
}

function goToPostFromMarquee(postId) {
  const section = document.getElementById('postsGrid');
  if (section) {
    section.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  // Open the post after a short delay so the page scrolls first
  setTimeout(function () {
    if (typeof openPost === 'function') openPost(postId);
  }, 450);
}

// ===================== FETCH AND DISPLAY POSTS =====================
async function loadPosts() {
  try {
    const res = await fetch('/api/posts');
    const posts = await res.json();

    const container = document.getElementById('postsGrid');

    if (!posts || posts.length === 0) {
      container.innerHTML = `
        <div class="text-center col-span-full py-12">
          <p class="text-gray-500 text-lg">No posts yet. Check back soon for updates!</p>
        </div>`;
      if (typeof buildNoaPostMarquee === 'function') buildNoaPostMarquee([]);
      return;
    }

    container.innerHTML = posts.map(post => `
      <article class="bg-white rounded-3xl shadow-lg overflow-hidden hover:shadow-2xl transition-all duration-300 transform hover:-translate-y-2 cursor-pointer" onclick="openPost(${post.id})">
        ${post.image ? `
          <div class="h-48 overflow-hidden">
            <img src="${post.image}" alt="${post.title}" class="w-full h-full object-cover hover:scale-110 transition-transform duration-300">
          </div>` : `
          <div class="h-48 bg-gradient-to-br from-[#19A975] to-[#158a5f] flex items-center justify-center">
            <i class="fas fa-newspaper text-white text-6xl"></i>
          </div>`
        }
        
        <div class="p-6">
          <div class="flex items-center gap-3 text-sm text-gray-500 mb-3">
            <span><i class="fas fa-calendar"></i> ${post.date}</span>
            <span><i class="fas fa-user"></i> ${post.author}</span>
          </div>
          
          <h3 class="text-xl font-bold mb-3 line-clamp-2">${post.title}</h3>
          <p class="text-gray-600 mb-4 line-clamp-3">${post.excerpt || post.content.substring(0, 100) + '...'}</p>
          
          <button class="w-full py-3 border-2 border-[#19A975] text-[#19A975] rounded-2xl font-semibold hover:bg-[#19A975] hover:text-white transition">
            Read More <i class="fas fa-arrow-right ml-2"></i>
          </button>
        </div>
      </article>
    `).join('');

    buildNoaPostMarquee(posts);

    try {
      const params = new URLSearchParams(window.location.search);
      let deepId = params.get('post');
      if (!deepId && window.location.hash) {
        const m = window.location.hash.match(/#post-([A-Za-z0-9_-]+)/i);
        if (m) deepId = m[1];
      }
      if (deepId) setTimeout(() => openPost(deepId), 200);
    } catch (e) {}

  } catch (error) {
    console.error('Error loading posts:', error);
    document.getElementById('postsGrid').innerHTML = `
      <div class="text-center col-span-full py-12">
        <p class="text-red-500 text-lg">Failed to load posts. Please try again later.</p>
      </div>`;
  }
}

// ===================== OPEN POST DETAIL MODAL =====================
// ===================== OPEN POST - DELIGHTFUL VERSION =====================
async function openPost(postId) {
  try {
    const res = await fetch('/api/posts');
    const posts = await res.json();
    const post = posts.find(p => String(p.id) === String(postId));

    if (!post) return;

    // Calculate reading time
    const words = post.content.split(' ').length;
    const readTime = Math.max(1, Math.ceil(words / 200));

    const modal = document.createElement('div');
    modal.className = 'fixed inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center z-[500] p-4 animate-fadeIn';
    modal.onclick = (e) => { if (e.target === modal) modal.remove(); };

    modal.innerHTML = `
      <div class="bg-white rounded-3xl max-w-4xl w-full max-h-[90vh] overflow-hidden shadow-2xl animate-slideUp">
        <!-- Hero Image -->
        <div class="relative h-72 md:h-96 overflow-hidden">
          ${post.image? `
            <img src="${post.image}" alt="${post.title}" class="w-full h-full object-cover">
            <div class="absolute inset-0 bg-gradient-to-t from-black/70 via-black/20 to-transparent"></div>
          ` : `
            <div class="w-full h-full bg-gradient-to-br from-[#19A975] via-emerald-600 to-teal-700"></div>
          `}

          <!-- Close button -->
          <button onclick="this.closest('.fixed').remove()" class="absolute top-6 right-6 bg-white/90 backdrop-blur-md rounded-full w-12 h-12 text-xl hover:bg-white hover:scale-110 transition-all shadow-lg">
            ✕
          </button>

          <!-- Title overlay on image -->
          <div class="absolute bottom-0 left-0 right-0 p-8">
            <div class="flex items-center gap-4 text-white/90 text-sm mb-3">
              <span class="flex items-center gap-2"><i class="fas fa-calendar"></i> ${post.date}</span>
              <span class="text-white/50">•</span>
              <span class="flex items-center gap-2"><i class="fas fa-user"></i> ${post.author}</span>
              <span class="text-white/50">•</span>
              <span class="flex items-center gap-2"><i class="fas fa-clock"></i> ${readTime} min read</span>
            </div>
            <h1 class="text-3xl md:text-5xl font-bold text-white leading-tight">${post.title}</h1>
          </div>
        </div>

        <!-- Content -->
        <div class="p-8 md:p-12 overflow-y-auto max-h-[calc(90vh-24rem)] custom-scroll">
          <p class="text-xl text-gray-600 mb-8 leading-relaxed font-medium border-l-4 border-[#19A975] pl-6">${post.excerpt}</p>

          <div class="prose prose-lg max-w-none text-gray-700 leading-relaxed">
            ${post.content.split('\n\n').map(para => `<p class="mb-6">${para}</p>`).join('')}
          </div>

          <!-- Share bar -->
          <div class="mt-12 pt-8 border-t flex items-center justify-between flex-wrap gap-4">
            <div class="flex gap-3">
              <button type="button" onclick="copyPostLink('${post.id}', this)"
                class="px-6 py-3 bg-gray-100 hover:bg-gray-200 rounded-2xl font-semibold transition flex items-center gap-2">
                <i class="fas fa-link"></i> Share
              </button>
              <button onclick="printPostDocument('${post.id}')" class="px-6 py-3 bg-gray-100 hover:bg-gray-200 rounded-2xl font-semibold transition flex items-center gap-2">
                <i class="fas fa-print"></i> Print
              </button>
            </div>
            <button onclick="this.closest('.fixed').remove()" class="px-8 py-3 bg-[#19A975] text-white rounded-2xl font-semibold hover:bg-[#158a5f] hover:scale-105 transition-all shadow-lg">
              Done Reading
            </button>
          </div>
        </div>
      </div>
    `;

    document.body.appendChild(modal);

    // Animate progress bar on scroll
    const content = modal.querySelector('.custom-scroll');
    content.addEventListener('scroll', () => {
      const scrolled = content.scrollTop / (content.scrollHeight - content.clientHeight) * 100;
      // You can add a progress bar if you want
    });

  } catch (error) {
    console.error('Error opening post:', error);
  }
}

// Load posts when page loads
document.addEventListener('DOMContentLoaded', loadPosts);

// Preview uploaded profile image
function previewImage(input) {
  const preview = document.getElementById('imagePreview');
  
  if (input.files && input.files[0]) {
    const reader = new FileReader();
    
    reader.onload = function(e) {
      preview.innerHTML = `<img src="${e.target.result}" class="w-full h-full object-cover">`;
      preview.classList.remove('bg-gray-200');
    };
    
    reader.readAsDataURL(input.files[0]);
  } else {
    preview.innerHTML = `<i class="fas fa-user text-gray-400 text-3xl"></i>`;
    preview.classList.add('bg-gray-200');
  }
}

async function submitStaffApplication() {
  const name = document.getElementById('a_name').value.trim();
  const email = document.getElementById('a_email').value.trim();
  const phone = document.getElementById('a_phone').value.trim();
  const bio = document.getElementById('a_bio').value.trim();
  const imageFile = document.getElementById('a_image').files[0];

  if (!name || !email || !phone) {
    alert("Name, email and phone are required!");
    return;
  }

  // Create FormData for file upload
  const formData = new FormData();
  formData.append('name', name);
  formData.append('email', email);
  formData.append('phone', phone);
  formData.append('bio', bio);
  if (imageFile) {
    formData.append('image', imageFile);
  }

  try {
    const res = await fetch('/api/register-staff', {
      method: 'POST',
      body: formData  // Use FormData instead of JSON
    });

    const data = await res.json();

    if (res.ok) {
      alert(`✅ Application submitted successfully!
We will contact you for interview.`);
      document.getElementById('bioModal').classList.add('hidden');
      document.getElementById('adminFormModal').classList.add('hidden');
      document.getElementById('registerModal').classList.add('hidden');
      document.getElementById('adminForm').reset();
      document.getElementById('imagePreview').innerHTML = '<i class="fas fa-user text-gray-400 text-3xl"></i>';
      document.getElementById('imagePreview').classList.add('bg-gray-200');
    } else {
      alert(data.msg || "Registration failed");
    }
  } catch (err) {
    console.error(err);
    alert("Connection error. Please check your server.");
  }
}

// Store staff data temporarily
let tempStaffData = {};

// Show bio page
function showBioPage() {
  const name = document.getElementById('a_name').value.trim();
  const email = document.getElementById('a_email').value.trim();
  const phone = document.getElementById('a_phone').value.trim();

  if (!name || !email || !phone) {
    alert("Name, email and phone are required!");
    return;
  }

  document.getElementById('adminFormModal').classList.add('hidden');
  document.getElementById('bioModal').classList.remove('hidden');
}

// Close bio modal
function closeBioModal() {
  document.getElementById('bioModal').classList.add('hidden');
  document.getElementById('adminFormModal').classList.remove('hidden');
}

// Submit bio and go to photo modal
function submitBioAndGoToPhoto() {
  const bio = document.getElementById('a_bio').value.trim();
  
  if (!bio) {
    alert("Bio is required!");
    return;
  }

  // Store data temporarily
  tempStaffData = {
    name: document.getElementById('a_name').value.trim(),
    email: document.getElementById('a_email').value.trim(),
    phone: document.getElementById('a_phone').value.trim(),
    bio: bio
  };

  // Show photo modal
  document.getElementById('bioModal').classList.add('hidden');
  document.getElementById('photoModal').classList.remove('hidden');
}

// Preview final image
function previewFinalImage(input) {
  const preview = document.getElementById('finalImagePreview');
  
  if (input.files && input.files[0]) {
    const reader = new FileReader();
    
    reader.onload = function(e) {
      preview.innerHTML = `<img src="${e.target.result}" class="w-full h-full object-cover">`;
      preview.classList.remove('bg-gray-200');
    };
    
    reader.readAsDataURL(input.files[0]);
  } else {
    preview.innerHTML = '<i class="fas fa-user text-gray-400 text-5xl"></i>';
    preview.classList.add('bg-gray-200');
  }
}

// Skip photo and submit
function skipPhoto() {
  tempStaffData.hasImage = false;
  submitStaffApplication();
}

// Submit with photo
function submitWithPhoto() {
  const imageFile = document.getElementById('final_image').files[0];
  
  if (imageFile) {
    // Validate file size (5MB max)
    if (imageFile.size > 5 * 1024 * 1024) {
      alert("Image size must be less than 5MB!");
      return;
    }
    
    tempStaffData.hasImage = true;
  } else {
    tempStaffData.hasImage = false;
  }
  
  submitStaffApplication();
}

// Close photo modal
function closePhotoModal() {
  document.getElementById('photoModal').classList.add('hidden');
  document.getElementById('bioModal').classList.remove('hidden');
}

// Submit staff application (with or without photo)
async function submitStaffApplication() {
  const formData = new FormData();
  formData.append('name', tempStaffData.name);
  formData.append('email', tempStaffData.email);
  formData.append('phone', tempStaffData.phone);
  formData.append('bio', tempStaffData.bio);
  
  if (tempStaffData.hasImage) {
    const imageFile = document.getElementById('final_image').files[0];
    if (imageFile) {
      formData.append('image', imageFile);
    }
  }

  try {
    const res = await fetch('/api/register-staff', {
      method: 'POST',
      body: formData  // Use FormData for file upload
    });

    const data = await res.json();

    if (res.ok) {
      alert(`✅ Application submitted successfully!
We will contact you for interview.`);
      
      // Close all modals
      document.getElementById('photoModal').classList.add('hidden');
      document.getElementById('bioModal').classList.add('hidden');
      document.getElementById('adminFormModal').classList.add('hidden');
      document.getElementById('registerModal').classList.add('hidden');
      
      // Reset form
      document.getElementById('adminForm').reset();
      document.getElementById('a_bio').value = '';
      document.getElementById('imagePreview').innerHTML = '<i class="fas fa-user text-gray-400 text-3xl"></i>';
      document.getElementById('imagePreview').classList.add('bg-gray-200');
      document.getElementById('finalImagePreview').innerHTML = '<i class="fas fa-user text-gray-400 text-5xl"></i>';
      document.getElementById('finalImagePreview').classList.add('bg-gray-200');
      
      // Clear temp data
      tempStaffData = {};
    } else {
      alert(data.msg || "Registration failed");
    }
  } catch (err) {
    console.error(err);
    alert("Connection error. Please check your server.");
  }
}

// Preview image (for the first form - optional)
function previewImage(input) {
  const preview = document.getElementById('imagePreview');
  
  if (input.files && input.files[0]) {
    const reader = new FileReader();
    
    reader.onload = function(e) {
      preview.innerHTML = `<img src="${e.target.result}" class="w-full h-full object-cover">`;
      preview.classList.remove('bg-gray-200');
    };
    
    reader.readAsDataURL(input.files[0]);
  } else {
    preview.innerHTML = '<i class="fas fa-user text-gray-400 text-3xl"></i>';
    preview.classList.add('bg-gray-200');
  }
}

// Fetch and display posts
// Fetch and display posts
async function loadPosts() {
  try {
    const res = await fetch('/api/posts');
    const posts = await res.json();
    const list = Array.isArray(posts) ? posts : (posts && posts.posts) || [];

    // Spotlight under navbar (must run even if postsGrid is missing)
    if (typeof buildNoaPostMarquee === 'function') buildNoaPostMarquee(list);

    const grid = document.getElementById('postsGrid');
    if (!grid) return;

    if (!list.length) {
      grid.innerHTML = `
        <div class="text-center col-span-full py-12">
          <p class="text-gray-500 text-lg">No posts available yet.</p>
        </div>
      `;
      return;
    }

    grid.innerHTML = list.map(post => {
      const image = post.image
        ? `<img src="${post.image}" alt="${post.title}" class="w-full h-48 object-cover rounded-2xl">`
        : `<div class="w-full h-48 bg-gradient-to-br from-[#19A975] to-emerald-500 rounded-2xl flex items-center justify-center"><i class="fas fa-newspaper text-white text-5xl"></i></div>`;

      return `
        <article class="bg-white rounded-3xl shadow-sm border hover:shadow-xl transition group overflow-hidden">
          <div class="relative">
            ${image}
          </div>
          <div class="p-6">
            <div class="text-sm text-gray-500 mb-2 flex items-center gap-2">
              <span>${post.date}</span>
              <span class="text-gray-300">|</span>
              <span>${post.author}</span>
            </div>
            <h3 class="text-xl font-bold mb-2 group-hover:text-[#19A975] transition">
              ${post.title}
            </h3>
            <p class="text-gray-600 mb-4 leading-relaxed">
              ${post.excerpt}
            </p>
            <button onclick="openPost(${post.id})" class="inline-flex items-center gap-2 text-[#19A975] font-semibold hover:underline">
              Read Full Post
              <i class="fas fa-arrow-right"></i>
            </button>
          </div>
        </article>
      `;
    }).join('');

    // Deep link support for shared posts
    try {
      const params = new URLSearchParams(window.location.search);
      let deepId = params.get('post');
      if (!deepId && window.location.hash) {
        const m = window.location.hash.match(/#post-([A-Za-z0-9_-]+)/i);
        if (m) deepId = m[1];
      }
      if (deepId) setTimeout(() => openPost(deepId), 200);
    } catch (e) {}

  } catch (err) {
    console.error(err);
    const grid = document.getElementById('postsGrid');
    if (grid) {
      grid.innerHTML = `
        <div class="text-center col-span-full py-12">
          <p class="text-red-500 text-lg">Failed to load posts.</p>
        </div>
      `;
    }
  }
}

    function toggleZoom(itemId) {
  const item = document.getElementById(itemId);
  item.classList.toggle("zooming");
}



document.addEventListener("DOMContentLoaded", () => {
  const mainImage = document.getElementById("mainImage");
  const thumbs = document.querySelectorAll(".thumb");
  const thumbImages = Array.from(thumbs).map(thumb => thumb.querySelector("img"));
  const images = thumbImages.map(img => ({
    src: img.src,
    alt: img.alt
  }));

  let currentIndex = 0;
  let shuffleTimer = null;
  let isTransitioning = false;

  function showImage(index) {
    if (isTransitioning) return;
    isTransitioning = true;

    mainImage.classList.add("fade-out");

    setTimeout(() => {
      currentIndex = index;
      mainImage.src = images[currentIndex].src;
      mainImage.alt = images[currentIndex].alt;

      thumbs.forEach((thumb, i) => {
        thumb.classList.toggle("active", i === currentIndex);
      });

      mainImage.classList.remove("fade-out");
      mainImage.classList.add("fade-in");

      setTimeout(() => {
        mainImage.classList.remove("fade-in");
        isTransitioning = false;
      }, 350);
    }, 250);
  }

  function nextImage() {
    const nextIndex = (currentIndex + 1) % images.length;
    showImage(nextIndex);
  }

  function startShuffle() {
    stopShuffle();
    shuffleTimer = setInterval(nextImage, 5000);
  }

  function stopShuffle() {
    if (shuffleTimer) {
      clearInterval(shuffleTimer);
      shuffleTimer = null;
    }
  }

  thumbs.forEach((thumb, index) => {
    thumb.addEventListener("click", () => {
      showImage(index);
      startShuffle();
    });
  });

  showImage(0);
  startShuffle();
});



document.addEventListener('DOMContentLoaded', () => {
  loadPosts();
});


const teaser = document.getElementById('pdfTeaser');
const closeBtn = document.getElementById('closePdf');
const pdfFrame = document.getElementById('pdfFrame');

const pdfUrl = 'page.pdf';

teaser.addEventListener('click', () => {
  teaser.classList.add('open');
  pdfFrame.src = `${pdfUrl}#page=1&zoom=FitH`;
});

closeBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  teaser.classList.remove('open');
  pdfFrame.src = '';
});




const wrapper = document.getElementById('videoWrapper');
const video = document.getElementById('mainVideo');
const overlay = document.getElementById('overlay');

wrapper.addEventListener('click', () => {
  if (video.paused) {
    video.play().catch(e => console.log("Play error:", e));
    overlay.style.opacity = '0';
    setTimeout(() => overlay.style.display = 'none', 600);
  } else {
    video.pause();
  }
});

// Auto muted preview
video.addEventListener('loadedmetadata', () => {
  video.muted = true;
  video.loop = true;
  video.play().catch(() => {});
});


(function() {
  const video = document.getElementById('mainVideo');
  const overlay = document.getElementById('videoOverlay');
  const playBtn = document.getElementById('playBtn');
  const loading = document.getElementById('videoLoading');
  const durationEl = document.getElementById('duration');

  function formatTime(seconds) {
    if (isNaN(seconds)) return '--:--';
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  }

  function togglePlay() {
    if (video.paused || video.ended) {
      video.play();
    } else {
      video.pause();
    }
  }

  function updatePlayButton() {
    const isPlaying = !video.paused && !video.ended;
    overlay.classList.toggle('hidden', isPlaying);
    
    // Update button icon
    playBtn.innerHTML = isPlaying 
      ? `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="4" width="4" height="16"></rect><rect x="14" y="4" width="4" height="16"></rect></svg>`
      : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>`;
  }

  // Event listeners
  playBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    togglePlay();
  });

  video.addEventListener('click', togglePlay);
  
  video.addEventListener('play', updatePlayButton);
  video.addEventListener('pause', updatePlayButton);
  video.addEventListener('ended', updatePlayButton);

  video.addEventListener('waiting', () => loading.classList.add('active'));
  video.addEventListener('playing', () => loading.classList.remove('active'));
  video.addEventListener('canplay', () => loading.classList.remove('active'));

  video.addEventListener('loadedmetadata', () => {
    durationEl.textContent = formatTime(video.duration);
  });

  // Keyboard support
  video.addEventListener('keydown', (e) => {
    if (e.code === 'Space' || e.code === 'Enter') {
      e.preventDefault();
      togglePlay();
    }
  });

  // Set initial duration when ready
  if (video.readyState >= 1) {
    durationEl.textContent = formatTime(video.duration);
  }
})();



(function() {
  const galleryGrid = document.getElementById('galleryGrid');
  const lightbox = document.getElementById('lightbox');
  const lightboxImg = document.getElementById('lightboxImg');
  const lightboxCaption = document.getElementById('lightboxCaption');
  const lightboxCounter = document.getElementById('lightboxCounter');
  const lightboxClose = document.getElementById('lightboxClose');
  const lightboxPrev = document.getElementById('lightboxPrev');
  const lightboxNext = document.getElementById('lightboxNext');
  
  // CONFIG: Change this to match how many images you have
  const TOTAL_IMAGES = 14; // Set to your actual count (img1 through imgN)
  const IMAGE_FOLDER = '../gallery2/';
  const IMAGE_EXTENSION = '.jpg'; // Change to .png, .webp, etc. if needed
  
  let currentIndex = 0;
  let images = [];
  
  // Generate gallery items
  function initGallery() {
    for (let i = 1; i <= TOTAL_IMAGES; i++) {
      const item = document.createElement('div');
      item.className = 'gallery-item reveal';
      item.dataset.index = i - 1;
      
      // Stagger delay for entrance animation
      item.style.transitionDelay = `${(i - 1) * 0.08}s`;
      
      item.innerHTML = `
        <div class="gallery-skeleton" style="position:absolute;inset:0;z-index:0;"></div>
        <img class="gallery-img" 
             src="${IMAGE_FOLDER}img${i}${IMAGE_EXTENSION}" 
             alt="Gallery image ${i}"
             loading="lazy"
             onload="this.previousElementSibling.style.display='none'">
        <div class="gallery-glare"></div>
        <div class="gallery-item-info">
          <h4 class="gallery-item-title">Image ${i}</h4>
          <span class="gallery-item-number">0${i < 10 ? '0' + i : i}</span>
        </div>
      `;
      
      // 3D Tilt effect
      item.addEventListener('mousemove', handleTilt);
      item.addEventListener('mouseleave', resetTilt);
      item.addEventListener('click', () => openLightbox(i - 1));
      
      galleryGrid.appendChild(item);
      images.push({
        src: `${IMAGE_FOLDER}img${i}${IMAGE_EXTENSION}`,
        alt: `Gallery image ${i}`,
        title: `Image ${i}`
      });
    }
    
    // Trigger reveal animations
    setTimeout(() => {
      document.querySelectorAll('.reveal').forEach(el => el.classList.add('active'));
    }, 100);
  }
  
  // 3D Tilt handler
  function handleTilt(e) {
    const card = e.currentTarget;
    const rect = card.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const centerX = rect.width / 2;
    const centerY = rect.height / 2;
    const rotateX = (y - centerY) / centerY * -12;
    const rotateY = (x - centerX) / centerX * 12;
    
    card.style.transform = `perspective(1000px) rotateX(${rotateX}deg) rotateY(${rotateY}deg) scale3d(1.02, 1.02, 1.02)`;
    
    // Move glare
    const glare = card.querySelector('.gallery-glare');
    const glareX = (x / rect.width) * 100;
    const glareY = (y / rect.height) * 100;
    glare.style.background = `radial-gradient(circle at ${glareX}% ${glareY}%, rgba(255,255,255,0.3) 0%, transparent 60%)`;
  }
  
  function resetTilt(e) {
    const card = e.currentTarget;
    card.style.transform = 'perspective(1000px) rotateX(0) rotateY(0) scale3d(1, 1, 1)';
  }
  
  // Lightbox functions
  function openLightbox(index) {
    currentIndex = index;
    updateLightbox();
    lightbox.classList.add('active');
    document.body.style.overflow = 'hidden';
  }
  
  function closeLightbox() {
    lightbox.classList.remove('active');
    document.body.style.overflow = '';
  }
  
  function updateLightbox() {
    const img = images[currentIndex];
    lightboxImg.src = img.src;
    lightboxImg.alt = img.alt;
    lightboxCaption.textContent = img.title;
    lightboxCounter.textContent = `${currentIndex + 1} / ${TOTAL_IMAGES}`;
  }
  
  function nextImage() {
    currentIndex = (currentIndex + 1) % TOTAL_IMAGES;
    updateLightbox();
  }
  
  function prevImage() {
    currentIndex = (currentIndex - 1 + TOTAL_IMAGES) % TOTAL_IMAGES;
    updateLightbox();
  }
  
  // Lightbox events
  lightboxClose.addEventListener('click', closeLightbox);
  lightboxNext.addEventListener('click', (e) => { e.stopPropagation(); nextImage(); });
  lightboxPrev.addEventListener('click', (e) => { e.stopPropagation(); prevImage(); });
  
  lightbox.addEventListener('click', (e) => {
    if (e.target === lightbox) closeLightbox();
  });
  
  // Keyboard navigation
  document.addEventListener('keydown', (e) => {
    if (!lightbox.classList.contains('active')) return;
    if (e.key === 'Escape') closeLightbox();
    if (e.key === 'ArrowRight') nextImage();
    if (e.key === 'ArrowLeft') prevImage();
  });
  
  // Swipe support for mobile
  let touchStartX = 0;
  lightbox.addEventListener('touchstart', (e) => {
    touchStartX = e.changedTouches[0].screenX;
  });
  lightbox.addEventListener('touchend', (e) => {
    const touchEndX = e.changedTouches[0].screenX;
    const diff = touchStartX - touchEndX;
    if (Math.abs(diff) > 50) {
      diff > 0 ? nextImage() : prevImage();
    }
  });
  
  // Intersection Observer for scroll reveals (fallback/enhancement)
  const observer = new IntersectionObserver((entries) => {
    entries.forEach(entry => {
      if (entry.isIntersecting) {
        entry.target.classList.add('active');
      }
    });
  }, { threshold: 0.1 });
  
  // Initialize
  initGallery();
  document.querySelectorAll('.reveal').forEach(el => observer.observe(el));
})();



(function () {
  const track = document.getElementById('shiftTrack');
  const gallery = document.getElementById('shiftGallery');
  const lightbox = document.getElementById('shiftLightbox');
  const lightboxImg = document.getElementById('shiftLightboxImg');
  const lightboxClose = document.getElementById('shiftLightboxClose');

  function openLightbox(src) {
    lightboxImg.src = src;
    lightbox.classList.add('open');
  }
  function closeLightbox() {
    lightbox.classList.remove('open');
    lightboxImg.src = '';
  }
  lightboxClose.addEventListener('click', closeLightbox);
  lightbox.addEventListener('click', (e) => { if (e.target === lightbox) closeLightbox(); });

  fetch('/api/gallery/gallery3')
    .then(r => r.json())
    .then(images => {
      if (!Array.isArray(images) || images.length === 0) {
        gallery.innerHTML = `
          <div class="shift-gallery-empty">
            <i class="fa-solid fa-images"></i>
            <strong>Photos are on the way</strong>
            <span>Drop images into <code>/public/gallery3</code> and they'll appear here automatically.</span>
          </div>`;
        return;
      }

      // Duplicate the set once so the CSS marquee (translateX -50%) loops seamlessly.
      const slideSet = images.concat(images);
      track.innerHTML = slideSet.map((src, i) => `
        <div class="shift-slide" data-src="${src}">
          <img src="${src}" alt="NOA gallery photo ${(i % images.length) + 1}" loading="lazy">
          <span class="shift-slide-tag">NOA</span>
        </div>
      `).join('');

      track.querySelectorAll('.shift-slide').forEach(slide => {
        slide.addEventListener('click', () => openLightbox(slide.dataset.src));
      });
    })
    .catch(() => {
      gallery.innerHTML = `
        <div class="shift-gallery-empty">
          <i class="fa-solid fa-triangle-exclamation"></i>
          <strong>Gallery unavailable</strong>
          <span>Couldn't load photos right now — check back shortly.</span>
        </div>`;
    });
})();

// Site-wide helpers (login modals, menus, etc.)
// Core AI chat + progressive reveal are defined inline in index.html.
(function () {
  window.showLoginModal = window.showLoginModal || function () {
    var m = document.getElementById('loginModal');
    if (m) m.classList.remove('hidden');
  };
  window.hideLoginModal = window.hideLoginModal || function () {
    var m = document.getElementById('loginModal');
    if (m) m.classList.add('hidden');
  };
  window.showRegisterModal = window.showRegisterModal || function () {
    var m = document.getElementById('registerModal');
    if (m) m.classList.remove('hidden');
  };
  window.hideRegisterModal = window.hideRegisterModal || function () {
    var m = document.getElementById('registerModal');
    if (m) m.classList.add('hidden');
  };
  window.toggleMobileMenu = window.toggleMobileMenu || function () {
    var o = document.getElementById('mobileOverlay');
    if (o) o.classList.toggle('hidden');
  };
  window.closeMobileMenu = window.closeMobileMenu || function (e) {
    if (e && e.target && e.target.id !== 'mobileOverlay') return;
    var o = document.getElementById('mobileOverlay');
    if (o) o.classList.add('hidden');
  };
  window.toggleSubmenu = window.toggleSubmenu || function (btn) {
    if (!btn) return;
    var sub = btn.nextElementSibling;
    if (sub) sub.classList.toggle('hidden');
    var icon = btn.querySelector('.fa-chevron-down');
    if (icon) icon.classList.toggle('rotate-180');
  };
  window.toggleMobileSubmenu = window.toggleMobileSubmenu || window.toggleSubmenu;
  window.toggleDesktopSidebar = window.toggleDesktopSidebar || function () {
    var s = document.getElementById('desktopSidebar');
    if (s) s.classList.toggle('hidden');
  };
})();




(function () {
  // =====================================================
  //  CONFIG
  // =====================================================
  const AMO_FOLDER = "AMO/";

  const EXAM_FOLDER_NAMES = [
    "SASMO EXAM",
    "BB EXAM"
    // add more folders here
  ];

  const MAX_IMAGES = 80;

  // =====================================================
  //  CODE
  // =====================================================
  const display      = document.getElementById("amo-display");
  const hero         = document.getElementById("amo-hero");
  const mediaWrap    = document.querySelector(".amo-media-wrap");
  const moreBtn      = document.getElementById("amo-more-btn");
  const gallery      = document.getElementById("amo-gallery");
  const galleryTitle = document.getElementById("amo-gallery-title");
  const folderGrid   = document.getElementById("amo-folder-grid");
  const mediaGrid    = document.getElementById("amo-media-grid");
  const closeBtn     = document.getElementById("amo-gallery-close");
  const backBtn      = document.getElementById("amo-gallery-back");

  let AMO_MEDIA = [];
  let EXAM_FOLDERS = {};
  let shuffleTimer = null;
  let currentMedia = null;

  // ---------- helpers ----------
  function buildUrl(folder, filename) {
    const cleanFolder = folder.replace(/\/+$/, "");
    const encodedFolder = cleanFolder
      .split("/")
      .map(p => encodeURIComponent(p))
      .join("/");
    return encodedFolder + "/" + encodeURIComponent(filename);
  }

  function fileExists(url) {
    return new Promise(resolve => {
      const img = new Image();
      img.onload = () => resolve(true);
      img.onerror = () => {
        const video = document.createElement("video");
        video.preload = "metadata";
        video.muted = true;
        video.onloadedmetadata = () => { video.src = ""; resolve(true); };
        video.onerror = () => resolve(false);
        video.src = url;
      };
      img.src = url + (url.includes("?") ? "&" : "?") + "t=" + Date.now();
    });
  }

  async function scanFolder(folderName) {
    const found = [];
    console.log(`Scanning: ${folderName}`);

    for (let i = 1; i <= MAX_IMAGES; i++) {
      // FIXED: clean template strings, no \( or spaces
      const candidates = [
        `img${i}.jpeg`, `img${i}.jpg`, `img${i}.png`,
        `img${i}.webp`, `img${i}.gif`,
        `img${i}.mp4`, `img${i}.webm`
      ];

      for (const name of candidates) {
        const url = buildUrl(folderName, name);
        if (await fileExists(url)) {
          const isVideo = /\.(mp4|webm)$/i.test(name);
          found.push({ src: url, type: isVideo ? "video" : "image" });
          console.log(`  ✓ ${name}`);
          break;
        }
      }
    }
    return found;
  }

  // ---------- AMO load ----------
  async function loadAMO() {
    const specialUrl = buildUrl(AMO_FOLDER, "AMO.png");
    if (await fileExists(specialUrl)) {
      AMO_MEDIA.push({ src: specialUrl, type: "image" });
    }
    const scanned = await scanFolder(AMO_FOLDER);
    AMO_MEDIA = AMO_MEDIA.concat(scanned);

    const seen = new Set();
    AMO_MEDIA = AMO_MEDIA.filter(m => {
      if (seen.has(m.src)) return false;
      seen.add(m.src);
      return true;
    });
  }

  // ---------- Hero ----------
  function showMedia(item) {
    if (!item) return;
    currentMedia = item;
    const oldVideo = mediaWrap.querySelector("video");
    if (oldVideo) oldVideo.remove();

    if (item.type === "video") {
      hero.style.display = "none";
      const v = document.createElement("video");
      v.src = item.src;
      v.muted = true;
      v.loop = true;
      v.playsInline = true;
      v.autoplay = true;
      v.className = "amo-hero";
      mediaWrap.appendChild(v);
      v.play().catch(() => {});
    } else {
      hero.style.display = "block";
      hero.src = item.src;
    }
  }

  function startShuffle() {
    if (AMO_MEDIA.length < 2) return;
    clearInterval(shuffleTimer);
    shuffleTimer = setInterval(() => {
      let next;
      do {
        next = AMO_MEDIA[Math.floor(Math.random() * AMO_MEDIA.length)];
      } while (next.src === currentMedia?.src && AMO_MEDIA.length > 1);
      showMedia(next);
    }, 2000);
  }

  // ---------- Gallery navigation ----------
  function openGallery() {
    clearInterval(shuffleTimer);
    gallery.classList.remove("hidden");
    showFolderLevel();
  }

  function closeGallery() {
    gallery.classList.add("hidden");
    mediaGrid.classList.add("hidden");
    folderGrid.style.display = "";
    if (backBtn) backBtn.classList.add("hidden");
    startShuffle();
  }

  function showFolderLevel() {
    galleryTitle.textContent = "EXAM FOLDERS";
    folderGrid.innerHTML = "";
    mediaGrid.classList.add("hidden");
    folderGrid.style.display = "grid";
    if (backBtn) backBtn.classList.add("hidden");

    Object.keys(EXAM_FOLDERS).forEach(name => {
      const media = EXAM_FOLDERS[name];
      const card = document.createElement("div");
      card.className = "amo-folder-card";

      const thumb = media.find(m => m.type === "image");
      if (thumb) {
        const img = document.createElement("img");
        img.src = thumb.src;
        img.className = "folder-thumb";
        card.appendChild(img);
      }

      const label = document.createElement("div");
      label.className = "folder-name";
      label.textContent = name;
      card.appendChild(label);

      card.addEventListener("click", () => openFolder(name));
      folderGrid.appendChild(card);
    });
  }

  function openFolder(folderName) {
    const media = EXAM_FOLDERS[folderName] || [];
    galleryTitle.textContent = folderName;
    folderGrid.style.display = "none";
    mediaGrid.classList.remove("hidden");
    mediaGrid.innerHTML = "";
    if (backBtn) backBtn.classList.remove("hidden");

    // Size classes for varied look
    const sizes = ["", "size-large", "size-tall", "size-wide", "size-small", "", "size-tall", ""];

    media.forEach((item, index) => {
      const el = document.createElement("div");
      el.className = "amo-media-item " + sizes[index % sizes.length];

      if (item.type === "video") {
        const v = document.createElement("video");
        v.src = item.src;
        v.muted = true;
        v.loop = true;
        v.playsInline = true;
        v.preload = "metadata";
        el.appendChild(v);

        const io = new IntersectionObserver(entries => {
          entries.forEach(e => {
            if (e.isIntersecting) v.play().catch(() => {});
            else v.pause();
          });
        }, { threshold: 0.4 });
        io.observe(v);
      } else {
        const img = document.createElement("img");
        img.src = item.src;
        img.loading = "lazy";
        el.appendChild(img);
      }

      el.addEventListener("click", () => openLightbox(item));
      mediaGrid.appendChild(el);
    });
  }

  // ---------- Lightbox ----------
  function openLightbox(item) {
    let box = document.querySelector(".amo-lightbox");
    if (!box) {
      box = document.createElement("div");
      box.className = "amo-lightbox";
      box.innerHTML = `
        <button class="amo-lightbox-close">✕</button>
        <div class="amo-lightbox-content"></div>
      `;
      document.body.appendChild(box);

      box.querySelector(".amo-lightbox-close").addEventListener("click", closeLightbox);
      box.addEventListener("click", e => {
        if (e.target === box) closeLightbox();
      });
    }

    const content = box.querySelector(".amo-lightbox-content");
    content.innerHTML = "";

    if (item.type === "video") {
      const v = document.createElement("video");
      v.src = item.src;
      v.controls = true;
      v.autoplay = true;
      v.playsInline = true;
      content.appendChild(v);
    } else {
      const img = document.createElement("img");
      img.src = item.src;
      content.appendChild(img);
    }

    box.classList.add("active");
    document.body.style.overflow = "hidden";
  }

  function closeLightbox() {
    const box = document.querySelector(".amo-lightbox");
    if (box) {
      box.classList.remove("active");
      const video = box.querySelector("video");
      if (video) video.pause();
    }
    document.body.style.overflow = "";
  }

  // ---------- Events ----------
  if (display) display.addEventListener("click", openGallery);
  if (moreBtn) moreBtn.addEventListener("click", e => {
    e.stopPropagation();
    openGallery();
  });
  if (closeBtn) closeBtn.addEventListener("click", closeGallery);
  if (backBtn) backBtn.addEventListener("click", showFolderLevel);

  document.addEventListener("keydown", e => {
    if (e.key === "Escape") {
      if (document.querySelector(".amo-lightbox.active")) {
        closeLightbox();
      } else if (!gallery.classList.contains("hidden")) {
        closeGallery();
      }
    }
  });

  // ---------- BOOT ----------
  (async function init() {
    console.log("%cAMO Enhanced Gallery starting...", "color:#0ff");
    await loadAMO();

    if (AMO_MEDIA.length === 0) {
      console.error("No media found in AMO folder");
      return;
    }

    showMedia(AMO_MEDIA[0]);
    setTimeout(startShuffle, 4000);

    EXAM_FOLDERS["AMO"] = AMO_MEDIA;

    for (const name of EXAM_FOLDER_NAMES) {
      const media = await scanFolder(name);
      if (media.length) EXAM_FOLDERS[name] = media;
    }

    console.log("Ready →", Object.keys(EXAM_FOLDERS));
  })();
})();