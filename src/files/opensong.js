/******************************************************************************
 * OpenSong Remote                                                            *
 * Modernized client for OpenSong Automation API (HTTP + WebSocket)           *
 ******************************************************************************/

$.support.cors = true;

var OpenSongHost = 'http://127.0.0.1:8082/';
var OpenSongWs = 'ws://127.0.0.1:8082/ws';

var lastMode = '';          // N = normal, B = black, F = freeze, H = hide, X = none
var lastSectie = -1;
var lastSlide = -1;
var currentSectie = -1;
var currentSlide = -1;
var totalSlides = -1;
var Playlist = null;
var sok = null;
var loadServiceBusy = false;
var loadControllerBusy = false;
var updateStatusBusy = false;
var pendingStatusData = null;
var statusPollTimer = null;
var statusPollIntervalMs = 2000;
var lastUrl = '';
var invoegVersie = 1;       // 2 = comma-separated order; 1 = space-separated

// Request tokens to prevent stale async responses from overwriting newer views
var controllerRequestToken = 0;
var quickRequestToken = 0;
var remoteRequestToken = 0;
var searchRequestToken = 0;
var insertRequestToken = 0;
var controllerSlideData = {};   // slideId -> parsed metadata for chips/labels
var controllerSectionIds = [];  // ordered slide ids in current section

// Automatic retry settings for transient slide/song text fetch failures
var TEXT_FETCH_TIMEOUT = 8000;
var SLIDE_MAX_RETRIES = 3;
var SLIDE_RETRY_DELAYS = [250, 600, 1200];

function shouldRetryAjax(xhr) {
  if (!xhr) { return true; }
  var status = xhr.status;
  if (status === 401 || status === 403) {
    return false;
  }
  return true;
}

function normalizeTextSize(raw) {
  var s = String(raw === undefined || raw === null ? '' : raw).replace(',', '.');
  var n = parseFloat(s);
  if (isNaN(n)) {
    return 8;
  }
  if (n < 1) { return 1; }
  if (n > 15) { return 15; }
  return Math.round(n * 10) / 10;
}

// Connection & auto-reconnect state
var connectionState = 'disconnected'; // 'connected' | 'connecting' | 'reconnecting' | 'disconnected'
var reconnectAttempt = 0;
var reconnectDelays = [2, 4, 8, 12, 15]; // seconds (capped exponential backoff)
var reconnectTimer = null;
var reconnectCountdownTimer = null;
var reconnectSecondsLeft = 0;
var manualDisconnect = false;
var userInitiatedConnect = false;
var lastRemotePresentId = null;

// Cached song list for Insert Song
var allSongFolders = [];    // real subfolder names (excluding ( Main ) / ( All ))
var loadedSongs = [];       // [{ name, folder, displayFolder }]
var selectedSongItem = null;

var VALID_PAGES = [
  'service-manager',
  'slide-controller',
  'quick-control',
  'remote-screen',
  'presentatie',
  'search',
  'alert',
  'setup',
  'info'
];

var FOLDER_ALL = '( All )';
var FOLDER_MAIN = '( Main )';

function getStored(key, fallback) {
  var v = localStorage.getItem(key);
  if (v === null || v === undefined || v === '') {
    return fallback;
  }
  return v;
}

function normalizeHost(rawHost) {
  var h = $.trim(rawHost || '');
  h = h.replace(/^(https?|wss?):\/\//i, '');
  h = h.replace(/\/.*$/, '');
  h = h.replace(/:\d+$/, '');
  return h;
}

function isMainFolder(name) {
  return /^\(\s*main\s*\)$/i.test($.trim(name || ''));
}

function isAllFolder(name) {
  return /^\(\s*all\s*\)$/i.test($.trim(name || ''));
}

var hadSavedHostBeforeDefaults = !!(localStorage.getItem('OpenSongHost'));

function initDefaults() {
  if (hadSavedHostBeforeDefaults) {
    localStorage.setItem('OpenSongConfigured', '1');
  }
  if (localStorage.getItem('OpenSongHost') === null) {
    localStorage.setItem('OpenSongHost', '127.0.0.1');
  }
  if (localStorage.getItem('OpenSongPort') === null) {
    localStorage.setItem('OpenSongPort', '8082');
  }
  if (localStorage.getItem('OpenSongPwd') === null) {
    localStorage.setItem('OpenSongPwd', '');
  }
  var ts = parseFloat(localStorage.getItem('OpenSongtekstSize'));
  if (isNaN(ts) || ts < 1 || ts > 15) {
    localStorage.setItem('OpenSongtekstSize', '8');
  }
  if (!localStorage.getItem('OpenSongDiaregelaar')) {
    localStorage.setItem('OpenSongDiaregelaar', 'a');
  }
  if (!localStorage.getItem('OpenSongRemote')) {
    localStorage.setItem('OpenSongRemote', 'b');
  }
  if (!localStorage.getItem('OpenSongDisplay')) {
    localStorage.setItem('OpenSongDisplay', '2');
  }
  updateEndpointsFromStorage();
}

function updateEndpointsFromStorage() {
  var host = normalizeHost(getStored('OpenSongHost', '127.0.0.1')) || '127.0.0.1';
  var port = $.trim(getStored('OpenSongPort', '8082')) || '8082';
  OpenSongHost = 'http://' + host + ':' + port + '/';
  OpenSongWs = 'ws://' + host + ':' + port + '/ws';
  $('.js-drawer-host').text(host + ':' + port);
}

function makeBaseAuth(password) {
  return 'Basic ' + btoa(password);
}

function getAjaxAuthOptions() {
  var pwd = localStorage.getItem('OpenSongPwd') || '';
  if (pwd !== '') {
    return {
      headers: { Authorization: makeBaseAuth(pwd) },
      xhrFields: { withCredentials: true }
    };
  }
  return {};
}

function formatVerseLabel(rawId, compact) {
  if (!rawId) {
    return '';
  }
  var id = $.trim(String(rawId));
  var m;

  if (/^B/i.test(id)) {
    m = id.slice(1);
    return i18n.t('setup.bridge') + (m ? ' ' + m : '');
  }
  if (/^C/i.test(id)) {
    m = id.slice(1);
    return i18n.t('setup.chorus') + (m ? ' ' + m : '');
  }
  if (/^T/i.test(id)) {
    m = id.slice(1);
    return i18n.t('setup.tag') + (m ? ' ' + m : '');
  }
  if (/^P/i.test(id)) {
    m = id.slice(1);
    return i18n.t('setup.preChorus') + (m ? ' ' + m : '');
  }
  if (/^V/i.test(id)) {
    m = id.slice(1);
    if (compact) {
      return m || '1';
    }
    return i18n.t('setup.verse') + (m ? ' ' + m : '');
  }
  return id;
}

function getTypeLabel(type) {
  switch ((type || '').toLowerCase()) {
    case 'song': return i18n.t('state.typeSong');
    case 'scripture': return i18n.t('state.typeScripture');
    case 'image': return i18n.t('state.typeImage');
    case 'custom': return i18n.t('state.typeCustom');
    case 'external': return i18n.t('state.typeExternal');
    case 'blank': return i18n.t('state.typeBlank');
    default: return i18n.t('state.typeOther');
  }
}

initDefaults();

window.OpenSong = {
  getElement: function(event) {
    var targ;
    if (!event) {
      event = window.event;
    }
    if (event.target) {
      targ = event.target;
    } else if (event.srcElement) {
      targ = event.srcElement;
    }
    if (targ && targ.nodeType === 3) {
      targ = targ.parentNode;
    }
    return $(targ);
  },

  applyTranslations: function() {
    $('#set-submit').text($.t('setup.connect'));
    $('#lblSetHost').text($.t('setup.host'));
    $('#lblSetPort').text($.t('setup.port'));
    $('#lblSetWw').text($.t('setup.ww'));
    $('#barConnection').text($.t('setup.barConnection'));
    $('#barState').text($.t('setup.barState'));
    $('#barSlide').text($.t('setup.barSlide'));
    $('#barRemote').text($.t('setup.barRemote'));
    $('#toon1').text($.t('setup.tonen'));
    $('#toon2').text($.t('setup.tonen'));
    $('#lblSize').text($.t('setup.textsize'));
    $('#screen-size-input').attr('aria-label', $.t('setup.textsize'));
    $('#lblDia1').text($.t('setup.dia1'));
    $('#lblDia2').text($.t('setup.dia2'));
    $('#lblDia3').text($.t('setup.dia3'));
    $('#lblRemote1').text($.t('setup.remote1'));
    $('#lblRemote2').text($.t('setup.remote2'));
    $('#lblRemote3').text($.t('setup.dia3'));
    $('#lblMode1').text($.t('setup.mode1'));
    $('#lblMode2').text($.t('setup.mode2'));

    $('.status-show').text($.t('state.normal'));
    $('.status-zwart').text($.t('state.black'));
    $('.status-theme').text($.t('state.hide'));
    $('.status-freeze').text($.t('state.freeze'));

    $('#nav-info').text($.t('nav.info'));
    $('#nav-admin').text($.t('nav.admin'));
    $('#nav-control').text($.t('nav.control'));
    $('#nav-quick').text($.t('nav.quick'));
    $('#nav-alert').text($.t('nav.alert'));
    $('#nav-setup').text($.t('nav.setup'));
    $('#nav-remote').text($.t('nav.remote'));
    $('#nav-searchP').text($.t('nav.searchP'));
    $('#nav-searchL').text($.t('nav.searchL'));

    $('#navGroupControl').text($.t('nav.groupControl'));
    $('#navGroupLibrary').text($.t('nav.groupLibrary'));
    $('#navGroupTools').text($.t('nav.groupTools'));
    $('#navGroupSystem').text($.t('nav.groupSystem'));

    $('#navHeadService').text($.t('nav.headService'));
    $('#navHeadSlide').text($.t('nav.headSlide'));
    $('#navHeadQuick').text($.t('nav.headQuick'));
    $('#navHeadAlert').text($.t('nav.headAlert'));
    $('#navHeadSetup').text($.t('nav.headSetup'));
    $('#navHeadSearchP').text($.t('nav.headSearchP'));
    $('#navHeadSearchL').text($.t('nav.headSearchL'));
    $('#navHeadInfo').text($.t('nav.info'));

    $('.tabService').text($.t('nav.tabService'));
    $('.tabSlide').text($.t('nav.tabSlide'));
    $('.tabQuick').text($.t('nav.tabQuick'));
    $('.tabSearchL').text($.t('nav.tabSearchL'));

    $('#quick-current-tag').text($.t('state.quickCurrent'));
    $('#quick-next-tag').text($.t('state.quickNext'));
    $('#quick-empty-title').text($.t('setup.net6'));
    $('#quick-empty-desc').text($.t('setup.net6Hint'));
    $('#quick-empty-btn').text($.t('state.openPresentations'));
    $('#lblQuickUp').text($.t('state.quickUp'));
    $('#lblQuickDown').text($.t('state.quickDown'));
    $('#lblQuickBefore').text($.t('state.quickBefore'));
    $('#lblQuickAfter').text($.t('state.quickAfter'));
    $('.lbl-quick-song').text($.t('state.quickSongHint'));
    $('#quick-before').attr('title', $.t('state.quickBeforeTitle')).attr('aria-label', $.t('state.quickBeforeTitle'));
    $('#quick-after').attr('title', $.t('state.quickAfterTitle')).attr('aria-label', $.t('state.quickAfterTitle'));
    $('#quick-up').attr('aria-label', $.t('state.quickUp') + ' (' + $.t('state.up') + ')');
    $('#quick-down').attr('aria-label', $.t('state.quickDown') + ' (' + $.t('state.down') + ')');

    $('#lblServicePrev').text($.t('state.left'));
    $('#lblServiceNext').text($.t('state.right'));
    $('#lblCtrlPrev').text($.t('state.up'));
    $('#lblCtrlNext').text($.t('state.down'));
    $('#lblCtrl2Prev').text($.t('state.up'));
    $('#lblCtrl2Next').text($.t('state.down'));
    $('.lbl-start-blank').text($.t('state.startBlank'));
    $('.lbl-skip-song').text($.t('state.skipSong'));
    $('.js-btn-start-blank').attr('title', $.t('state.startBlankTitle')).attr('aria-label', $.t('state.startBlankTitle'));
    $('.js-btn-skip-song').attr('title', $.t('state.skipSongTitle')).attr('aria-label', $.t('state.skipSongTitle'));
    $('.lbl-mode-popup').text($.t('state.modus'));

    $('#service-summary-hint').text($.t('state.tapToOpen'));
    $('#lblAlertText').text($.t('alert.message'));
    $('#alert-text').attr('placeholder', $.t('alert.placeholder'));
    $('#alert-submit').text($.t('alert.show'));
    $('#alert-cancel').text($.t('alert.hide'));

    $('#set-show').text($.t('state.startshow'));
    $('#set-stop1').text($.t('state.stopshow'));
    $('#set-stop2').text($.t('state.yes'));
    $('#song-insert').text($.t('search.insert'));
    $('#song-insert2').text($.t('search.insert'));
    $('#song-map').text($.t('search.songMap'));
    $('#song-filter').attr('placeholder', $.t('search.filterPlaceholder'));
    $('#song-tekst').text($.t('song.lyrics'));
    $('#lblSetVerse').text($.t('song.setverse'));

    $('#sets-status').text($.t('search.wait'));
    $('#song-status').text($.t('search.wait'));
    $('#lblsearchsets').text($.t('search.sets'));
    $('#running1').text($.t('state.running'));
    $('.yes').text($.t('state.yes'));
    $('.no').text($.t('state.cancel'));

    $('.js-reconnect-btn').text($.t('setup.reconnect'));
    $('.js-banner-settings').text($.t('nav.setup'));

    OpenSong.updateConnectionUI();
  },

  initApp: function() {
    OpenSong.populateSettingsInputs();

    var hashPage = (window.location.hash || '').replace(/^#/, '').split('?')[0];
    var configured = localStorage.getItem('OpenSongConfigured') === '1';
    var savedPage = localStorage.getItem('OpenSongLastPage');
    var targetPage = 'service-manager';

    if (hashPage && $.inArray(hashPage, VALID_PAGES) !== -1) {
      targetPage = hashPage;
    } else if (configured) {
      targetPage = (savedPage && $.inArray(savedPage, VALID_PAGES) !== -1) ? savedPage : 'service-manager';
    } else {
      targetPage = 'setup';
    }

    OpenSong.highlightActiveNav(targetPage);

    var currentPageObj = $.mobile.pageContainer ? $.mobile.pageContainer.pagecontainer('getActivePage') : null;
    var currentPageId = (currentPageObj && currentPageObj.length) ? currentPageObj.attr('id') : '';
    if (currentPageId !== targetPage) {
      $('body').pagecontainer('change', '#' + targetPage);
    }

    // Automatically connect on startup (without kicking user to Setup on failure)
    if (configured || getStored('OpenSongHost', '') !== '') {
      OpenSong.connect(false);
    }
  },

  highlightActiveNav: function(pageId) {
    $('.os-drawer-link').removeClass('is-active');
    $('.os-drawer-link[data-page="' + pageId + '"]').addClass('is-active');

    $('.os-tab').removeClass('is-active');
    if (pageId === 'service-manager') {
      $('.os-tab.tabService').addClass('is-active');
    } else if (pageId === 'slide-controller') {
      $('.os-tab.tabSlide').addClass('is-active');
    } else if (pageId === 'quick-control') {
      $('.os-tab.tabQuick').addClass('is-active');
    } else if (pageId === 'search') {
      $('.os-tab.tabSearchL').addClass('is-active');
    }
  },

  updateConnectionUI: function() {
    var $pills = $('.js-conn-pill');
    var $boxes = $('.js-conn-status-box');
    var $texts = $('.js-conn-text');
    var $banners = $('.js-reconnect-banner');
    var $bannerMsgs = $('.js-reconnect-msg');
    var $remoteStatus = $('.js-remote-status');

    $pills.removeClass('is-connected is-connecting is-reconnecting is-disconnected');
    $boxes.removeClass('is-connected is-connecting is-reconnecting is-disconnected');

    var label = i18n.t('setup.net4');
    var bannerText = '';
    var showBanner = false;

    if (connectionState === 'connected') {
      $pills.addClass('is-connected');
      $boxes.addClass('is-connected');
      label = i18n.t('setup.net2');
      showBanner = false;
    } else if (connectionState === 'connecting') {
      $pills.addClass('is-connecting');
      $boxes.addClass('is-connecting');
      label = i18n.t('setup.reconnectingNow');
      bannerText = i18n.t('setup.net1', { host: OpenSongHost });
      showBanner = true;
    } else if (connectionState === 'reconnecting') {
      $pills.addClass('is-reconnecting');
      $boxes.addClass('is-reconnecting');
      if (reconnectSecondsLeft > 0) {
        label = i18n.t('setup.reconnecting', { seconds: reconnectSecondsLeft });
        bannerText = i18n.t('setup.net4') + ' · ' + label;
      } else {
        label = i18n.t('setup.reconnectingNow');
        bannerText = label;
      }
      showBanner = true;
    } else {
      $pills.addClass('is-disconnected');
      $boxes.addClass('is-disconnected');
      label = i18n.t('setup.net4');
      bannerText = i18n.t('setup.net4');
      showBanner = true;
    }

    $texts.text(label);
    $bannerMsgs.text(bannerText);
    if (showBanner) {
      $banners.removeAttr('hidden');
      $remoteStatus.text(bannerText).removeAttr('hidden');
    } else {
      $banners.attr('hidden', 'hidden');
      $remoteStatus.attr('hidden', 'hidden');
    }
  },

  clearReconnectTimers: function() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (reconnectCountdownTimer) {
      clearInterval(reconnectCountdownTimer);
      reconnectCountdownTimer = null;
    }
    reconnectSecondsLeft = 0;
  },

  scheduleReconnect: function() {
    if (manualDisconnect) {
      return;
    }
    OpenSong.clearReconnectTimers();
    var idx = Math.min(reconnectAttempt, reconnectDelays.length - 1);
    var delaySec = reconnectDelays[idx];
    reconnectAttempt++;
    reconnectSecondsLeft = delaySec;
    connectionState = 'reconnecting';
    OpenSong.updateConnectionUI();
    $('#host-status').text(i18n.t('setup.reconnecting', { seconds: reconnectSecondsLeft }));

    reconnectCountdownTimer = setInterval(function() {
      reconnectSecondsLeft = Math.max(0, reconnectSecondsLeft - 1);
      OpenSong.updateConnectionUI();
      if (connectionState === 'reconnecting') {
        $('#host-status').text(
          reconnectSecondsLeft > 0
            ? i18n.t('setup.reconnecting', { seconds: reconnectSecondsLeft })
            : i18n.t('setup.reconnectingNow')
        );
      }
      if (reconnectSecondsLeft <= 0 && reconnectCountdownTimer) {
        clearInterval(reconnectCountdownTimer);
        reconnectCountdownTimer = null;
      }
    }, 1000);

    reconnectTimer = setTimeout(function() {
      reconnectTimer = null;
      OpenSong.connect(false);
    }, delaySec * 1000);
  },

  connect: function(isManual) {
    userInitiatedConnect = !!isManual;
    manualDisconnect = false;
    OpenSong.clearReconnectTimers();
    updateEndpointsFromStorage();

    if (sok) {
      var prev = sok;
      sok = null;
      try {
        prev.onopen = null;
        prev.onmessage = null;
        prev.onerror = null;
        prev.onclose = null;
        if (prev.readyState === 0 || prev.readyState === 1) {
          prev.close();
        }
      } catch (e) {}
    }

    connectionState = 'connecting';
    OpenSong.updateConnectionUI();
    $('#host-status2').text('');
    $('#host-status').text(i18n.t('setup.net1', { host: OpenSongHost }));

    if (!('WebSocket' in window)) {
      connectionState = 'disconnected';
      OpenSong.updateConnectionUI();
      $('#host-status').text(i18n.t('setup.net5'));
      return;
    }

    var isMixedContent = (window.location && window.location.protocol === 'https:' && /^ws:\/\//i.test(OpenSongWs));
    if (isMixedContent) {
      $('#host-status2').text('Blocked by HTTPS: browsers prevent connecting to insecure ' + OpenSongWs + ' from an https:// page.');
    }

    var ws;
    try {
      ws = new WebSocket(OpenSongWs);
    } catch (e) {
      if (!isMixedContent) {
        $('#host-status2').text(OpenSongWs + (e && e.message ? ' (' + e.message + ')' : ''));
      }
      OpenSong.scheduleReconnect();
      return;
    }
    sok = ws;

    ws.onopen = function() {
      if (ws !== sok) { return; }
      OpenSong.clearReconnectTimers();
      reconnectAttempt = 0;
      connectionState = 'connected';
      localStorage.setItem('OpenSongConfigured', '1');
      OpenSong.updateConnectionUI();
      $('#host-status').text(i18n.t('setup.net2'));

      try {
        ws.send('/ws/subscribe/presentation');
      } catch (e) {}

      OpenSong.Herladen();

      if (userInitiatedConnect && $('#setup').is(':visible')) {
        userInitiatedConnect = false;
        $('body').pagecontainer('change', '#service-manager');
      } else {
        userInitiatedConnect = false;
      }
    };

    ws.onmessage = function(evt) {
      if (ws !== sok) { return; }
      OpenSong.updateStatus(evt.data);
    };

    ws.onerror = function() {
      if (ws !== sok) { return; }
      // onclose will normally follow and schedule reconnect
    };

    ws.onclose = function(evt) {
      if (ws !== sok) { return; }
      sok = null;
      OpenSong.stopStatusPolling();
      if (!isMixedContent) {
        var code = (evt && evt.code) ? ' (code ' + evt.code + ')' : '';
        $('#host-status2').text(OpenSongWs + code);
      }
      OpenSong.scheduleReconnect();
    };
  },

  forceReconnect: function(event) {
    if (event) { event.preventDefault(); }
    reconnectAttempt = 0;
    OpenSong.connect(false);
  },

  setHost: function(event) {
    if (event) { event.preventDefault(); }
    var host = normalizeHost($('#set-host').val());
    var port = $.trim($('#set-port').val()) || '8082';
    var pwd = $.trim($('#set-pwd').val());

    if (!host) {
      host = '127.0.0.1';
    }
    $('#set-host').val(host);
    $('#set-port').val(port);

    localStorage.setItem('OpenSongHost', host);
    localStorage.setItem('OpenSongPort', port);
    localStorage.setItem('OpenSongPwd', pwd);
    localStorage.setItem('OpenSongConfigured', '1');
    OpenSong.saveDisplaySettings();

    reconnectAttempt = 0;
    OpenSong.connect(true);
  },

  populateSettingsInputs: function() {
    $('#set-host').val(getStored('OpenSongHost', '127.0.0.1'));
    $('#set-port').val(getStored('OpenSongPort', '8082'));
    $('#set-pwd').val(localStorage.getItem('OpenSongPwd') || '');

    var ts = String(normalizeTextSize(getStored('OpenSongtekstSize', '8')));
    $('#screen-size').val(ts);
    $('#screen-size-input').val(ts);

    var remote = getStored('OpenSongRemote', 'b');
    $('input:radio[name="screensoort-"]').prop('checked', false)
      .filter('[value="' + remote + '"]').prop('checked', true);

    var dia = getStored('OpenSongDiaregelaar', 'a');
    $('input:radio[name="regelaarsoort-"]').prop('checked', false)
      .filter('[value="' + dia + '"]').prop('checked', true);

    var display = getStored('OpenSongDisplay', '2');
    $('input:radio[name="display-"]').prop('checked', false)
      .filter('[value="' + display + '"]').prop('checked', true);
  },

  showHost: function() {
    OpenSong.populateSettingsInputs();
    OpenSong.updateConnectionUI();
  },

  saveDisplaySettings: function() {
    var remote = $('input[name="screensoort-"]:checked').val();
    if (remote) { localStorage.setItem('OpenSongRemote', remote); }
    var rawTs = $('#screen-size-input').val();
    if (rawTs === undefined || $.trim(String(rawTs)) === '') {
      rawTs = $('#screen-size').val();
    }
    if (rawTs !== undefined && $.trim(String(rawTs)) !== '') {
      var ts = String(normalizeTextSize(rawTs));
      localStorage.setItem('OpenSongtekstSize', ts);
      $('#screen-size').val(ts);
      $('#screen-size-input').val(ts);
    }
    var dia = $('input[name="regelaarsoort-"]:checked').val();
    if (dia) { localStorage.setItem('OpenSongDiaregelaar', dia); }
    var disp = $('input[name="display-"]:checked').val();
    if (disp) { localStorage.setItem('OpenSongDisplay', disp); }
  },

  saveSettings: function() {
    OpenSong.saveDisplaySettings();
  },

  startStatusPolling: function(intervalMs) {
    var ms = (typeof intervalMs === 'number' && intervalMs >= 400) ? intervalMs : 2000;
    if (statusPollTimer && statusPollIntervalMs === ms) {
      return;
    }
    OpenSong.stopStatusPolling();
    statusPollIntervalMs = ms;
    statusPollTimer = setInterval(function() {
      if (document.hidden) { return; }
      if (connectionState !== 'connected') { return; }
      if (lastMode === 'X' || lastMode === '' || !Playlist || totalSlides <= 0) {
        OpenSong.getStatus();
      } else {
        OpenSong.stopStatusPolling();
      }
    }, ms);
  },

  stopStatusPolling: function() {
    if (statusPollTimer) {
      clearInterval(statusPollTimer);
      statusPollTimer = null;
    }
  },

  Herladen: function() {
    lastMode = '';
    lastSectie = -1;
    lastSlide = -1;
    currentSectie = -1;
    currentSlide = -1;
    totalSlides = -1;
    Playlist = null;
    loadServiceBusy = false;
    loadControllerBusy = false;
    updateStatusBusy = false;
    pendingStatusData = null;
    $('#search-sets').empty();
    $('#search-folders').empty();
    allSongFolders = [];
    loadedSongs = [];
    OpenSong.getStatus();
    OpenSong.startStatusPolling(2000);
    if ($('#search').is(':visible')) {
      OpenSong.loadSearch();
    }
    if ($('#presentatie').is(':visible')) {
      OpenSong.showPresent();
    }
  },

  getAllPlaylistSlides: function() {
    var slides = [];
    if (!Playlist) { return slides; }
    $(Playlist).find('response').children('slide').each(function() {
      var $s = $(this);
      var id = $s.attr('identifier');
      if (id !== undefined && id !== '') {
        slides.push({
          identifier: String(id),
          name: $s.attr('name') || '',
          type: ($s.attr('type') || '').toLowerCase(),
          title: $s.find('title').text() || '',
          sectie: parseInt($s.attr('sectie'), 10) || 0
        });
      }
    });
    return slides;
  },

  loadService: function(event, attempt) {
    if (event && typeof event.preventDefault === 'function') { event.preventDefault(); }
    var retryAttempt = (typeof attempt === 'number') ? attempt : 0;
    if (loadServiceBusy && retryAttempt === 0) { return; }
    loadServiceBusy = true;

    function retryLoadService(allowRetry) {
      if (allowRetry && retryAttempt < SLIDE_MAX_RETRIES) {
        var delay = SLIDE_RETRY_DELAYS[Math.min(retryAttempt, SLIDE_RETRY_DELAYS.length - 1)];
        setTimeout(function() {
          if (lastMode === 'X') {
            loadServiceBusy = false;
            return;
          }
          OpenSong.loadService(null, retryAttempt + 1);
        }, delay);
      } else {
        loadServiceBusy = false;
        if (connectionState === 'connected') {
          OpenSong.startStatusPolling(2000);
        }
      }
    }

    $.ajax({
      type: 'GET',
      url: OpenSongHost + 'presentation/slide/list',
      dataType: 'xml',
      timeout: TEXT_FETCH_TIMEOUT,
      success: function(xmlPlaylist) {
        var prevName = 'xxxxxxxxx';
        var prevType = '';
        var sectionNum = 1;
        var sections = [];
        var currentSectionObj = null;

        $(xmlPlaylist).find('response').children().each(function() {
          var $el = $(this);
          var id = $el.attr('identifier');
          if (!id) { return; }
          var name = $el.attr('name') || '';
          var type = ($el.attr('type') || '').toLowerCase();
          var title = $el.find('title').text() || '';

          if (name !== prevName || type !== prevType || type === 'blank') {
            sectionNum++;
            currentSectionObj = {
              sectie: sectionNum,
              slideId: String(id),
              name: name,
              title: title,
              type: type,
              count: 1
            };
            sections.push(currentSectionObj);
          } else if (currentSectionObj) {
            currentSectionObj.count++;
          }
          $el.attr('sectie', sectionNum);
          prevName = name;
          prevType = type;
        });

        // OpenSong may report running="1" slightly before the slide list is ready
        if (sections.length === 0) {
          retryLoadService(true);
          return;
        }

        Playlist = xmlPlaylist;
        var n = $(xmlPlaylist).find('response').find('slide').length;
        totalSlides = n;
        OpenSong.stopStatusPolling();

        var $ul = $('#service-list');
        $ul.empty();
        var itemNum = 0;

        for (var i = 0; i < sections.length; i++) {
          var sec = sections[i];
          var isBlank = (sec.type === 'blank');
          var displayName = isBlank
            ? i18n.t('state.blankSlide')
            : (sec.name || sec.title || (i18n.t('setup.slide') + ' ' + sec.slideId));

          var $li = $('<li>').addClass('os-service-item').attr('slide', sec.slideId).attr('sectie', sec.sectie);
          var $a = $('<a href="#">')
            .addClass('os-service-row')
            .toggleClass('is-blank', isBlank)
            .attr('slide', sec.slideId)
            .attr('sectie', sec.sectie);

          if (!isBlank) {
            itemNum++;
            $a.append($('<span>').addClass('os-service-num').text(itemNum));
          } else {
            $a.append(
              $('<span>').addClass('os-service-num').html(
                '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="4" y="6" width="16" height="12" rx="2"/></svg>'
              )
            );
          }

          var $body = $('<div>').addClass('os-service-body');
          $body.append($('<div>').addClass('os-service-name').text(displayName));

          if (!isBlank) {
            var $meta = $('<div>').addClass('os-service-meta');
            $meta.append($('<span>').addClass('os-type-badge').text(getTypeLabel(sec.type)));
            var slideLabel = sec.count === 1
              ? i18n.t('state.slideSingle')
              : i18n.t('state.slidePlural', { count: sec.count });
            $meta.append($('<span>').addClass('os-slide-count').text(slideLabel));
            $body.append($meta);
          }

          $a.append($body);
          $a.on('click', OpenSong.setSectie);
          $li.append($a);
          $ul.append($li);
        }

        // Update currentSectie now that Playlist has sectie attributes
        if (currentSlide > 0) {
          var activeSec = $(Playlist).find('response').find('slide[identifier="' + currentSlide + '"]').attr('sectie');
          if (activeSec) {
            currentSectie = activeSec;
          }
        }

        loadServiceBusy = false;
        OpenSong.showService();
        if ($('#slide-controller').is(':visible')) {
          lastSectie = -1;
          OpenSong.loadController();
        }
        if ($('#quick-control').is(':visible')) {
          OpenSong.loadQuickControl();
        }
      },
      error: function(xhr) {
        retryLoadService(shouldRetryAjax(xhr));
      }
    });
  },

  showService: function() {
    if (currentSlide == -1) {
      if (lastMode === 'X') {
        OpenSong.renderEmptyService();
      }
      if (connectionState === 'connected') {
        OpenSong.getStatus();
      }
      return;
    }

    var targetSectie = currentSectie;
    if ((!targetSectie || targetSectie == 0) && Playlist) {
      targetSectie = $(Playlist).find('response').find('slide[identifier="' + currentSlide + '"]').attr('sectie');
      currentSectie = targetSectie;
    }

    var $items = $('#service-list .os-service-row');
    $items.removeClass('is-active');
    $('#service-list .os-live-badge').remove();

    var totalNonBlank = $('#service-list .os-service-row:not(.is-blank)').length;
    var activeNonBlankNum = 0;
    var ip = 0;
    var ih = 0;
    var found = false;

    $items.each(function() {
      var $row = $(this);
      if (!$row.hasClass('is-blank')) {
        activeNonBlankNum++;
      }
      if (String($row.attr('sectie')) === String(targetSectie)) {
        $row.addClass('is-active');
        $row.append($('<span>').addClass('os-live-badge').text(i18n.t('state.live')));
        var off = $row.offset();
        if (off) {
          ip = off.top;
          ih = $row.outerHeight();
        }
        found = true;
        return false;
      }
    });

    if (totalNonBlank > 0) {
      if (found && $('#service-list .os-service-row.is-active').length && !$('#service-list .os-service-row.is-active').hasClass('is-blank')) {
        $('#service-summary-count').text(i18n.t('state.itemCount', { current: activeNonBlankNum, total: totalNonBlank }));
      } else {
        $('#service-summary-count').text(i18n.t('state.itemsTotal', { total: totalNonBlank }));
      }
      $('#service-summary').show();
    } else {
      $('#service-summary').hide();
    }

    if (found && $('#service-manager').is(':visible')) {
      var wh = $(window).height() - 140;
      var ws = $(window).scrollTop();
      if (((ip + ih - ws) > wh) || ((ip - ih) < ws)) {
        window.scrollTo(0, Math.max(0, ip - wh / 2));
      }
    }
  },

  renderEmptyService: function() {
    $('#service-summary').hide();
    var $ul = $('#service-list');
    $ul.html(
      '<li class="os-empty-state">' +
        '<div class="os-empty-icon">' +
          '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="13" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>' +
        '</div>' +
        '<h3 class="os-empty-title"></h3>' +
        '<p class="os-empty-desc"></p>' +
        '<a href="#presentatie" class="os-btn os-btn-primary" data-role="none"></a>' +
      '</li>'
    );
    $ul.find('.os-empty-title').text(i18n.t('setup.net6'));
    $ul.find('.os-empty-desc').text(i18n.t('setup.net6Hint'));
    $ul.find('a.os-btn').text(i18n.t('state.openPresentations'));
  },

  // ---------- Jump to Start (blank before item) & Skip Song (blank after item) ----------
  goToStartBlank: function(event) {
    if (event) { event.preventDefault(); }
    var slides = OpenSong.getAllPlaylistSlides();
    if (!slides.length || currentSlide == -1) {
      OpenSong.previousItem();
      return;
    }

    var idx = -1;
    for (var i = 0; i < slides.length; i++) {
      if (slides[i].identifier === String(currentSlide)) {
        idx = i;
        break;
      }
    }
    if (idx === -1) {
      OpenSong.previousItem();
      return;
    }

    var cur = slides[idx];
    // Find first slide of the current section
    var secStart = idx;
    while (secStart > 0 && slides[secStart - 1].sectie === cur.sectie && cur.type !== 'blank') {
      secStart--;
    }

    // If we are inside a non-blank item, jump to the blank slide immediately before it (if any)
    // or to the very first slide of the item if not already there.
    if (cur.type !== 'blank') {
      if (secStart > 0 && slides[secStart - 1].type === 'blank') {
        OpenSong.doeAktie('text', 'presentation/slide/' + slides[secStart - 1].identifier);
        return;
      }
      if (idx > secStart) {
        OpenSong.doeAktie('text', 'presentation/slide/' + slides[secStart].identifier);
        return;
      }
    }

    // Otherwise (already on blank or first slide with no preceding blank), look further back for a blank slide
    for (var b = secStart - 1; b >= 0; b--) {
      if (slides[b].type === 'blank') {
        OpenSong.doeAktie('text', 'presentation/slide/' + slides[b].identifier);
        return;
      }
    }

    // Fallback: previous item
    if (secStart > 0) {
      var prevSec = slides[secStart - 1].sectie;
      var target = secStart - 1;
      while (target > 0 && slides[target - 1].sectie === prevSec) {
        target--;
      }
      OpenSong.doeAktie('text', 'presentation/slide/' + slides[target].identifier);
    } else {
      OpenSong.doeAktie('text', 'presentation/slide/' + slides[0].identifier);
    }
  },

  skipToNextBlank: function(event) {
    if (event) { event.preventDefault(); }
    var slides = OpenSong.getAllPlaylistSlides();
    if (!slides.length || currentSlide == -1) {
      OpenSong.nextItem();
      return;
    }

    var idx = -1;
    for (var i = 0; i < slides.length; i++) {
      if (slides[i].identifier === String(currentSlide)) {
        idx = i;
        break;
      }
    }
    if (idx === -1) {
      OpenSong.nextItem();
      return;
    }

    var startScan = idx + 1;
    var cur = slides[idx];

    if (cur.type === 'blank') {
      // If standing on a blank slide right before a song, skip the following song to the next blank slide after it
      while (startScan < slides.length && slides[startScan].type === 'blank') {
        startScan++;
      }
      if (startScan < slides.length) {
        var skippedSec = slides[startScan].sectie;
        while (startScan < slides.length && slides[startScan].sectie === skippedSec) {
          startScan++;
        }
      }
    } else {
      // Skip past the remainder of the current section
      while (startScan < slides.length && slides[startScan].sectie === cur.sectie) {
        startScan++;
      }
    }

    // If the next slide after the section is a blank slide, jump straight to it
    if (startScan < slides.length && slides[startScan].type === 'blank') {
      OpenSong.doeAktie('text', 'presentation/slide/' + slides[startScan].identifier);
      return;
    }

    // Otherwise look forward for the next blank slide; if none exists, jump to the next section
    for (var f = startScan; f < slides.length; f++) {
      if (slides[f].type === 'blank') {
        OpenSong.doeAktie('text', 'presentation/slide/' + slides[f].identifier);
        return;
      }
    }

    if (startScan < slides.length) {
      OpenSong.doeAktie('text', 'presentation/slide/' + slides[startScan].identifier);
    } else {
      OpenSong.nextItem();
    }
  },

  // ---------- Slide Controller (concurrent loading with auto-retry) ----------
  getControllerSlide: function(requestedSlideId, token, attempt) {
    var retryAttempt = (typeof attempt === 'number') ? attempt : 0;

    function handleFailure(allowRetry) {
      if (token !== controllerRequestToken) { return; }
      if (allowRetry && retryAttempt < SLIDE_MAX_RETRIES) {
        var delay = SLIDE_RETRY_DELAYS[Math.min(retryAttempt, SLIDE_RETRY_DELAYS.length - 1)];
        setTimeout(function() {
          if (token !== controllerRequestToken) { return; }
          OpenSong.getControllerSlide(requestedSlideId, token, retryAttempt + 1);
        }, delay);
        return;
      }

      var $failedCard = $('#slides a.os-slide-card[slide="' + requestedSlideId + '"]');
      if ($failedCard.length) {
        $failedCard.addClass('is-load-failed');
        var $retryBtn = $('<button type="button" data-role="none">')
          .addClass('os-slide-retry')
          .text(i18n.t('setup.slideRetry'));
        $retryBtn.on('click', function(evt) {
          evt.preventDefault();
          evt.stopPropagation();
          $failedCard.removeClass('is-load-failed');
          $failedCard.find('.os-slide-body').html(
            '<div class="os-skeleton-line"></div><div class="os-skeleton-line"></div>'
          );
          OpenSong.getControllerSlide(requestedSlideId, controllerRequestToken, 0);
        });
        $failedCard.find('.os-slide-body').empty().append($retryBtn);
      }
    }

    $.ajax({
      type: 'GET',
      url: OpenSongHost + 'presentation/slide/' + requestedSlideId,
      dataType: 'xml',
      timeout: TEXT_FETCH_TIMEOUT,
      success: function(xmlSong) {
        // Ignore stale responses if user already switched to another section
        if (token !== controllerRequestToken) { return; }

        var $resp = $(xmlSong).find('response');
        var $slideNode = $resp.find('slide').first();
        if (!$resp.length || !$slideNode.length) {
          handleFailure(true);
          return;
        }

        var slideId = String($resp.attr('identifier') || requestedSlideId);
        var naam = $slideNode.attr('name') || '';
        var titel = $slideNode.find('title').text() || '';
        var verzenRaw = $.trim($slideNode.find('presentation').text() || '');
        var soort = ($slideNode.attr('type') || '').toLowerCase();
        var $innerSlide = $slideNode.find('slides > slide').first();

        if (!$innerSlide.length && soort !== 'blank' && soort !== 'image' && soort !== 'external') {
          handleFailure(true);
          return;
        }

        // Update header title & type badge (only once or from active slide)
        var heading = titel || naam || (i18n.t('setup.slide') + ' ' + slideId);
        $('#controller-titel').text(heading);
        if (soort) {
          $('#controller-type-badge').text(getTypeLabel(soort)).removeAttr('hidden');
        }

        // Update presentation order chips from this song's metadata
        var rawVerseId = $innerSlide.attr('id') || '';
        var presIndex = parseInt($innerSlide.attr('PresentationIndex'), 10) || 0;

        controllerSlideData[slideId] = {
          verseId: rawVerseId,
          presIndex: presIndex,
          type: soort,
          presOrder: verzenRaw
        };

        if (verzenRaw && ($('#controller-order').children().length === 0 || slideId === String(currentSlide))) {
          OpenSong.renderOrderChips(verzenRaw, presIndex);
        }

        var $bodyContainer = null;
        var $labelEl = null;
        var $targetCard = $('#slides a.os-slide-card[slide="' + slideId + '"]');
        if ($targetCard.length) {
          $targetCard.removeClass('is-load-failed');
          $bodyContainer = $targetCard.find('.os-slide-body');
          $labelEl = $targetCard.find('.os-slide-label');
        }

        if ($innerSlide.length && $bodyContainer) {
          var bodyText = $innerSlide.find('body').text() || '';
          var displayLabel = i18n.t('setup.slide') + ' ' + (controllerSectionIds.indexOf(slideId) + 1 || slideId);
          var html = '';

          if (soort === 'song' && rawVerseId) {
            displayLabel = formatVerseLabel(rawVerseId, false);
          } else if (soort === 'image') {
            var imgFile = $slideNode.find('filename').text() || '';
            imgFile = imgFile.replace(/^.*[\\\/]/, '');
            displayLabel = i18n.t('setup.dia3');
            if (imgFile) {
              bodyText = (bodyText ? bodyText + '\n' : '') + imgFile;
            }
          } else if (soort === 'external') {
            var app = $slideNode.attr('application') || '';
            var extFile = ($slideNode.attr('filename') || '').replace(/^.*[\\\/]/, '');
            var desc = $innerSlide.find('description').text() || '';
            displayLabel = app || i18n.t('state.typeExternal');
            bodyText = $.trim([desc, extFile].filter(Boolean).join(' – '));
          } else if (soort === 'scripture') {
            displayLabel = i18n.t('state.typeScripture');
          } else if (soort === 'custom') {
            displayLabel = i18n.t('state.typeCustom');
          }

          $labelEl.text(displayLabel);

          // Escape HTML safely before formatting line breaks & scripture verses
          var safeText = $('<div>').text(bodyText).html();
          safeText = safeText.replace(/^\t/gm, '&nbsp;&nbsp;&nbsp;&nbsp;');
          safeText = safeText.replace(/-\n/gm, '&shy;');
          safeText = safeText.replace(/\n/g, '<br>');
          safeText = safeText.replace(/[ \u00A0]<br>/g, ' ');

          if (soort === 'scripture') {
            safeText = safeText.replace(/(\d{1,3}[abc]?) /g, '<sup>$1&nbsp;</sup>');
          }

          if ($('#regelaarsoort-c').is(':checked')) {
            html = '<img src="' + OpenSongHost + 'presentation/slide/' + encodeURIComponent(slideId) + '/image/width:360/quality:85" alt="" />';
          } else if ($('#regelaarsoort-b').is(':checked')) {
            html = '<div class="os-slide-thumb"><img src="' + OpenSongHost + 'presentation/slide/' + encodeURIComponent(slideId) + '/image/width:240/quality:85" alt="" /></div>' +
                   (safeText || '<span class="os-slide-empty">' + i18n.t('state.blankSlide') + '</span>');
          } else {
            if (soort === 'image') {
              html = '<div class="os-slide-thumb"><img src="' + OpenSongHost + 'presentation/slide/' + encodeURIComponent(slideId) + '/image/width:180/quality:85" alt="" /></div>' +
                     (safeText || '');
            } else {
              html = safeText || '<span class="os-slide-empty">' + i18n.t('state.blankSlide') + '</span>';
            }
          }

          $targetCard.attr('vers', rawVerseId);
          $bodyContainer.html(html);
        }

        OpenSong.highlightActiveOrderChip();
      },
      error: function(xhr) {
        handleFailure(shouldRetryAjax(xhr));
      }
    });
  },

  renderOrderChips: function(presOrder, activePresIndex) {
    var $wrap = $('#controller-order');
    $wrap.empty();
    if (!presOrder) { return; }

    var parts = presOrder.split(/\s+/).filter(Boolean);
    for (var i = 0; i < parts.length; i++) {
      var label = formatVerseLabel(parts[i], true);
      var $chip = $('<button type="button" data-role="none">')
        .addClass('os-order-chip')
        .toggleClass('is-active', activePresIndex > 0 && (i + 1) === activePresIndex)
        .attr('data-order-index', i + 1)
        .text(label);

      $chip.on('click', (function(targetOrderIdx) {
        return function() {
          for (var sid in controllerSlideData) {
            if (controllerSlideData.hasOwnProperty(sid) && controllerSlideData[sid].presIndex === targetOrderIdx) {
              OpenSong.doeAktie('text', 'presentation/slide/' + sid);
              return;
            }
          }
        };
      })(i + 1));

      $wrap.append($chip);
    }
  },

  highlightActiveOrderChip: function() {
    var data = controllerSlideData[String(currentSlide)];
    if (!data || !data.presIndex) { return; }
    $('#controller-order .os-order-chip').removeClass('is-active')
      .filter('[data-order-index="' + data.presIndex + '"]').addClass('is-active');
  },

  loadController: function() {
    var existingCount = $('#slides li').length;
    if ((currentSectie == lastSectie) && (lastSectie != -1) && (existingCount > 0)) {
      // Retry any slide cards that previously failed to load
      $('#slides a.os-slide-card.is-load-failed').each(function() {
        var $failed = $(this);
        var sid = $failed.attr('slide');
        if (sid) {
          $failed.removeClass('is-load-failed');
          $failed.find('.os-slide-body').html(
            '<div class="os-skeleton-line"></div><div class="os-skeleton-line"></div>'
          );
          OpenSong.getControllerSlide(sid, controllerRequestToken, 0);
        }
      });
      OpenSong.showController();
      return;
    }
    if (loadControllerBusy) { return; }
    if (!Playlist || currentSlide == -1) {
      if (lastMode === 'X') {
        $('#controller-titel').text(i18n.t('setup.net6'));
        $('#controller-type-badge').attr('hidden', 'hidden');
        $('#controller-order').empty();
        $('#slides').html(
          '<li class="os-empty-state">' +
            '<h3 class="os-empty-title"></h3>' +
            '<p class="os-empty-desc"></p>' +
          '</li>'
        );
        $('#slides .os-empty-title').text(i18n.t('setup.net6'));
        $('#slides .os-empty-desc').text(i18n.t('setup.net6Hint'));
      }
      return;
    }

    lastSectie = currentSectie;
    controllerRequestToken++;
    var myToken = controllerRequestToken;
    controllerSlideData = {};
    controllerSectionIds = [];
    loadControllerBusy = true;

    var $ul = $('#slides');
    $ul.empty();
    $('#controller-order').empty();

    var slides = OpenSong.getAllPlaylistSlides();
    var curIdx = -1;
    for (var i = 0; i < slides.length; i++) {
      if (slides[i].identifier === String(currentSlide)) {
        curIdx = i;
        break;
      }
    }

    if (curIdx === -1) {
      loadControllerBusy = false;
      return;
    }

    var curSlideObj = slides[curIdx];
    var afterSectionIdx = curIdx + 1;

    if (curSlideObj.type === 'blank') {
      $('#controller-titel').text(i18n.t('state.blankSlide'));
      $('#controller-type-badge').text(i18n.t('state.typeBlank')).removeAttr('hidden');
      var $blankCard = $('<a href="#">')
        .addClass('os-slide-card is-active')
        .attr('slide', curSlideObj.identifier);
      $blankCard.append(
        $('<div>').addClass('os-slide-card-head').append(
          $('<span>').addClass('os-slide-label').text(i18n.t('state.blankSlide'))
        )
      );
      $blankCard.append(
        $('<div>').addClass('os-slide-body').append(
          $('<span>').addClass('os-slide-empty').text(i18n.t('state.blankSlide'))
        )
      );
      $blankCard.on('click', OpenSong.setSlide);
      $ul.append($('<li>').addClass('os-slide-item').append($blankCard));
      controllerSectionIds.push(curSlideObj.identifier);
    } else {
      var targetSectie = curSlideObj.sectie;
      $('#controller-titel').text(curSlideObj.name || curSlideObj.title || i18n.t('setup.slide'));
      $('#controller-type-badge').text(getTypeLabel(curSlideObj.type)).removeAttr('hidden');

      var sectionSlides = [];
      var lastInSectionIdx = curIdx;
      for (var j = 0; j < slides.length; j++) {
        if (slides[j].sectie === targetSectie) {
          sectionSlides.push(slides[j]);
          lastInSectionIdx = j;
        }
      }
      afterSectionIdx = lastInSectionIdx + 1;

      // 1. Render skeleton cards immediately for all slides in this section
      for (var k = 0; k < sectionSlides.length; k++) {
        var sObj = sectionSlides[k];
        controllerSectionIds.push(sObj.identifier);

        var $card = $('<a href="#">')
          .addClass('os-slide-card')
          .attr('slide', sObj.identifier)
          .attr('vers', '0');

        var $head = $('<div>').addClass('os-slide-card-head').append(
          $('<span>').addClass('os-slide-label').text(i18n.t('setup.slide') + ' ' + (k + 1))
        );
        var $body = $('<div>').addClass('os-slide-body').html(
          '<div class="os-skeleton-line"></div><div class="os-skeleton-line"></div>'
        );
        $card.append($head).append($body);
        $card.on('click', OpenSong.setSlide);
        $ul.append($('<li>').addClass('os-slide-item').append($card));
      }

      // 2. Fire ALL slide GET requests concurrently (no artificial 500ms delay!)
      for (var m = 0; m < sectionSlides.length; m++) {
        OpenSong.getControllerSlide(sectionSlides[m].identifier, myToken);
      }
    }

    // 3. Clearly separated "Up next" section (Next + Then)
    var upcoming = [];
    if (afterSectionIdx < slides.length) {
      var nextSlide = slides[afterSectionIdx];
      upcoming.push({ label: i18n.t('nav.next'), slide: nextSlide });

      var thenSectie = nextSlide.sectie;
      for (var u = afterSectionIdx + 1; u < slides.length; u++) {
        if (slides[u].sectie !== thenSectie) {
          upcoming.push({ label: i18n.t('nav.then'), slide: slides[u] });
          break;
        }
      }
    }

    if (upcoming.length > 0) {
      $ul.append(
        $('<li>').addClass('os-upnext-divider').append(
          $('<span>').addClass('os-upnext-label').text(i18n.t('nav.upNext'))
        )
      );

      for (var p = 0; p < upcoming.length; p++) {
        var item = upcoming[p];
        var upTitle = item.slide.type === 'blank'
          ? i18n.t('state.blankSlide')
          : (item.slide.name || item.slide.title || i18n.t('setup.slide'));
        if (item.slide.type !== 'blank' && item.slide.title && item.slide.name && item.slide.name !== item.slide.title) {
          upTitle = item.slide.name + ' – ' + item.slide.title;
        }

        var $upCard = $('<a href="#">')
          .addClass('os-slide-card is-upcoming')
          .attr('slide', item.slide.identifier);
        var $upLeft = $('<div>').addClass('os-upcoming-left')
          .append($('<span>').addClass('os-upcoming-tag').text(item.label))
          .append($('<span>').addClass('os-upcoming-title').text(upTitle));
        $upCard.append($upLeft);
        $upCard.append(
          '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;opacity:0.6;"><polyline points="9 18 15 12 9 6"/></svg>'
        );
        $upCard.on('click', OpenSong.setSlide);
        $ul.append($('<li>').addClass('os-slide-item').append($upCard));
      }
    }

    loadControllerBusy = false;
    OpenSong.showController();
  },

  showController: function() {
    if (currentSlide == -1) {
      if (lastMode !== 'X') {
        OpenSong.getStatus();
      }
      return;
    }

    var ip = 0;
    var ih = 0;
    var found = false;

    $('#slides .os-slide-card').removeClass('is-active');
    $('#slides .os-live-badge').remove();

    $('#slides a.os-slide-card:not(.is-upcoming)').each(function() {
      var $card = $(this);
      if (String($card.attr('slide')) === String(currentSlide)) {
        $card.addClass('is-active');
        $card.find('.os-slide-card-head').append(
          $('<span>').addClass('os-live-badge').text(i18n.t('state.live'))
        );
        var off = $card.offset();
        if (off) {
          ip = off.top;
          ih = $card.outerHeight();
        }
        found = true;
        return false;
      }
    });

    OpenSong.highlightActiveOrderChip();

    if (found && $('#slide-controller').is(':visible')) {
      var wh = $(window).height() - 160;
      var ws = $(window).scrollTop();
      if (((ip + ih - ws) > wh) || ((ip - ih) < ws)) {
        window.scrollTo(0, Math.max(0, ip - wh / 2));
      }
    }
  },

  // ---------- Live / Quick Control (Current + Next slide, idiot-proof buttons) ----------
  formatSlideBodyHtml: function($slideNode, $innerSlide, slideId, soort) {
    var bodyText = $innerSlide.find('body').text() || '';
    if (soort === 'image') {
      var imgFile = ($slideNode.find('filename').text() || '').replace(/^.*[\\\/]/, '');
      var imgUrl = OpenSongHost + 'presentation/slide/' + encodeURIComponent(slideId) + '/image/width:480/quality:85';
      var caption = imgFile ? ('<div class="os-muted" style="margin-top:6px;">' + $('<div>').text(imgFile).html() + '</div>') : '';
      return '<img src="' + imgUrl + '" alt="" />' + caption;
    }
    if (soort === 'external') {
      var app = $slideNode.attr('application') || '';
      var extFile = ($slideNode.attr('filename') || '').replace(/^.*[\\\/]/, '');
      var desc = $innerSlide.find('description').text() || '';
      bodyText = $.trim([app ? '(' + app + ')' : '', desc, extFile].filter(Boolean).join(' '));
    }
    var safeText = $('<div>').text(bodyText).html();
    safeText = safeText.replace(/^\t/gm, '&nbsp;&nbsp;&nbsp;&nbsp;');
    safeText = safeText.replace(/-\n/gm, '&shy;');
    safeText = safeText.replace(/\n/g, '<br>');
    safeText = safeText.replace(/[ \u00A0]<br>/g, ' ');
    if (soort === 'scripture') {
      safeText = safeText.replace(/(\d{1,3}[abc]?) /g, '<sup>$1&nbsp;</sup>');
    }
    return safeText || '<span class="os-slide-empty">' + i18n.t('state.blankSlide') + '</span>';
  },

  fetchQuickSlide: function(slot, slideObj, token, attempt) {
    var retryAttempt = (typeof attempt === 'number') ? attempt : 0;
    var $label = $('#quick-' + slot + '-label');
    var $title = $('#quick-' + slot + '-title');
    var $body = $('#quick-' + slot + '-body');

    function handleFailure(allowRetry) {
      if (token !== quickRequestToken) { return; }
      if (allowRetry && retryAttempt < SLIDE_MAX_RETRIES) {
        var delay = SLIDE_RETRY_DELAYS[Math.min(retryAttempt, SLIDE_RETRY_DELAYS.length - 1)];
        setTimeout(function() {
          if (token !== quickRequestToken) { return; }
          OpenSong.fetchQuickSlide(slot, slideObj, token, retryAttempt + 1);
        }, delay);
        return;
      }
      var $retryBtn = $('<button type="button" data-role="none">')
        .addClass('os-slide-retry')
        .text(i18n.t('setup.slideRetry'));
      $retryBtn.on('click', function(evt) {
        evt.preventDefault();
        $body.html('<div class="os-skeleton-line"></div><div class="os-skeleton-line"></div>');
        OpenSong.fetchQuickSlide(slot, slideObj, quickRequestToken, 0);
      });
      $body.empty().append($retryBtn);
    }

    $.ajax({
      type: 'GET',
      url: OpenSongHost + 'presentation/slide/' + encodeURIComponent(slideObj.identifier),
      dataType: 'xml',
      timeout: TEXT_FETCH_TIMEOUT,
      success: function(xmlSong) {
        if (token !== quickRequestToken) { return; }
        var $resp = $(xmlSong).find('response');
        var $slideNode = $resp.find('slide').first();
        if (!$resp.length || !$slideNode.length) {
          handleFailure(true);
          return;
        }
        var soort = ($slideNode.attr('type') || slideObj.type || '').toLowerCase();
        var $innerSlide = $slideNode.find('slides > slide').first();
        if (!$innerSlide.length && soort !== 'blank' && soort !== 'image' && soort !== 'external') {
          handleFailure(true);
          return;
        }

        var naam = $slideNode.attr('name') || slideObj.name || '';
        var titel = $slideNode.find('title').text() || slideObj.title || '';
        $title.text(titel || naam || '');

        var rawVerseId = $innerSlide.attr('id') || '';
        var badge = '';
        if (soort === 'song' && rawVerseId) {
          badge = formatVerseLabel(rawVerseId, false);
        } else if (soort === 'blank') {
          badge = i18n.t('state.blankSlide');
        } else {
          badge = getTypeLabel(soort);
        }
        if (badge) {
          $label.text(badge).removeAttr('hidden');
        } else {
          $label.attr('hidden', 'hidden');
        }

        if (soort === 'blank') {
          $body.html('<span class="os-slide-empty">' + i18n.t('state.blankSlide') + '</span>');
        } else {
          $body.html(OpenSong.formatSlideBodyHtml($slideNode, $innerSlide, slideObj.identifier, soort));
        }
      },
      error: function(xhr) {
        handleFailure(shouldRetryAjax(xhr));
      }
    });
  },

  loadQuickControl: function() {
    if (!Playlist || currentSlide == -1) {
      if (lastMode === 'X') {
        $('#quick-stage').attr('hidden', 'hidden');
        $('#quick-empty').removeAttr('hidden');
      }
      if (connectionState === 'connected') {
        OpenSong.getStatus();
      }
      return;
    }

    var slides = OpenSong.getAllPlaylistSlides();
    var curIdx = -1;
    for (var i = 0; i < slides.length; i++) {
      if (slides[i].identifier === String(currentSlide)) {
        curIdx = i;
        break;
      }
    }
    if (curIdx === -1) {
      return;
    }

    $('#quick-empty').attr('hidden', 'hidden');
    $('#quick-stage').removeAttr('hidden');

    quickRequestToken++;
    var myToken = quickRequestToken;

    var curSlideObj = slides[curIdx];
    var nextSlideObj = (curIdx + 1 < slides.length) ? slides[curIdx + 1] : null;

    // Populate current slide immediately, then fetch full content concurrently with next slide
    $('#quick-current-title').text(curSlideObj.type === 'blank' ? '' : (curSlideObj.name || curSlideObj.title || ''));
    if (curSlideObj.type === 'blank') {
      $('#quick-current-label').text(i18n.t('state.blankSlide')).removeAttr('hidden');
      $('#quick-current-body').html('<span class="os-slide-empty">' + i18n.t('state.blankSlide') + '</span>');
    } else {
      $('#quick-current-label').text(getTypeLabel(curSlideObj.type)).removeAttr('hidden');
      $('#quick-current-body').html('<div class="os-skeleton-line"></div><div class="os-skeleton-line"></div>');
      OpenSong.fetchQuickSlide('current', curSlideObj, myToken, 0);
    }

    $('#quick-next-hint').attr('hidden', 'hidden').text('');
    if (!nextSlideObj) {
      $('#quick-next-label').attr('hidden', 'hidden');
      $('#quick-next-title').text('');
      $('#quick-next-body').html('<span class="os-slide-empty">' + i18n.t('state.quickEnd') + '</span>');
    } else if (nextSlideObj.type === 'blank') {
      $('#quick-next-label').text(i18n.t('state.blankSlide')).removeAttr('hidden');
      $('#quick-next-title').text('');
      $('#quick-next-body').html('<span class="os-slide-empty">' + i18n.t('state.blankSlide') + '</span>');
      // Peek at what comes after the blank slide so the operator knows what is next
      for (var k = curIdx + 2; k < slides.length; k++) {
        if (slides[k].type !== 'blank') {
          var afterName = slides[k].name || slides[k].title || '';
          if (afterName) {
            $('#quick-next-hint').text(i18n.t('state.quickThen', { name: afterName })).removeAttr('hidden');
          }
          break;
        }
      }
    } else {
      $('#quick-next-title').text(nextSlideObj.name || nextSlideObj.title || '');
      $('#quick-next-label').text(getTypeLabel(nextSlideObj.type)).removeAttr('hidden');
      $('#quick-next-body').html('<div class="os-skeleton-line"></div><div class="os-skeleton-line"></div>');
      OpenSong.fetchQuickSlide('next', nextSlideObj, myToken, 0);
    }
  },

  // ---------- Remote Screen ----------
  showRemoteScreen: function(attempt, token) {
    var retryAttempt = (typeof attempt === 'number') ? attempt : 0;
    if (($('#screensoort-a').is(':checked')) && (lastMode !== 'B')) {
      $('#remote-screen').addClass('is-light');
    } else {
      $('#remote-screen').removeClass('is-light');
    }

    if (lastMode === 'N') {
      var myToken;
      if (retryAttempt === 0 || typeof token !== 'number') {
        remoteRequestToken++;
        myToken = remoteRequestToken;
      } else {
        myToken = token;
      }
      var sn = currentSlide;
      var tsize = normalizeTextSize(getStored('OpenSongtekstSize', '8'));

      function retryRemote(allowRetry) {
        if (myToken !== remoteRequestToken) { return; }
        if (allowRetry && retryAttempt < SLIDE_MAX_RETRIES) {
          var delay = SLIDE_RETRY_DELAYS[Math.min(retryAttempt, SLIDE_RETRY_DELAYS.length - 1)];
          setTimeout(function() {
            if (myToken !== remoteRequestToken) { return; }
            OpenSong.showRemoteScreen(retryAttempt + 1, myToken);
          }, delay);
        }
      }

      $.ajax({
        type: 'GET',
        url: OpenSongHost + 'presentation/slide/' + sn,
        dataType: 'xml',
        timeout: TEXT_FETCH_TIMEOUT,
        success: function(xmlSong) {
          if (myToken !== remoteRequestToken) { return; }
          var $slideNode = $(xmlSong).find('response').find('slide').first();
          if (!$slideNode.length) {
            retryRemote(true);
            return;
          }
          var titel = $slideNode.find('title').text() || '';
          var verzen = $.trim($slideNode.find('presentation').text() || '');
          var $inner = $slideNode.find('slides').find('slide').first();
          var soort = ($slideNode.attr('type') || '').toLowerCase();

          if (!$inner.length && soort !== 'blank' && soort !== 'image' && soort !== 'external') {
            retryRemote(true);
            return;
          }

          if (titel !== '' && verzen !== '') {
            var aVerzen = verzen.split(/\s+/);
            var currentVers = parseInt($inner.attr('PresentationIndex'), 10) || 0;
            var out = [];
            for (var i = 0; i < aVerzen.length; i++) {
              var lbl = formatVerseLabel(aVerzen[i], true);
              if (i === (currentVers - 1)) {
                out.push('<strong>' + $('<div>').text(lbl).html() + '</strong>');
              } else {
                out.push($('<div>').text(lbl).html());
              }
            }
            titel = $('<div>').text(titel).html() + ': ' + out.join(', ');
          } else {
            titel = $('<div>').text(titel).html();
          }

          var bodyText = $inner.find('body').text() || '';

          if ((soort === 'image') || ($('#screensoort-c').is(':checked'))) {
            $('#current-screen-titel').css('font-size', (tsize * 0.85) + 'vmin').html('');
            $('#remote-main').addClass('geenpad');
            var ww = $(window).width();
            var wh = $(window).height() - 20;
            var imgUrl = OpenSongHost + 'presentation/slide/' + encodeURIComponent(sn);
            if (wh < (ww * 16 / 9)) {
              imgUrl += '/image/height:' + wh;
            } else {
              imgUrl += '/image/width:' + ww;
            }
            imgUrl += '/' + Date.now();
            $('#current-screen-tekst').css('font-size', '1px').html('<img src="' + imgUrl + '" style="max-width:100vw;max-height:100vh;" alt="" />');
            return;
          }

          $('#remote-main').removeClass('geenpad');
          $('#current-screen-titel').css('font-size', (tsize * 0.85) + 'vmin').html(titel);

          if (soort === 'external') {
            var app = $slideNode.attr('application') || '';
            var bestand = ($slideNode.attr('filename') || '').replace(/^.*[\\\/]/, '');
            var desc = $inner.find('description').text() || '';
            bodyText = bodyText + '(' + app + ') ' + desc + ' - ' + bestand;
          }

          var safe = $('<div>').text(bodyText).html();
          if (soort === 'scripture') {
            safe = safe.replace(/(\d{1,3}[abc]?) /g, '<sup>$1&nbsp;</sup>');
          }
          safe = safe.replace(/^\t/gm, '&nbsp;&nbsp;&nbsp;&nbsp;');
          safe = safe.replace(/-\n/gm, '&shy;');
          safe = safe.replace(/\n/g, '<br>');
          safe = safe.replace(/[ \u00A0]<br>/g, ' ');

          $('#current-screen-tekst').css('font-size', tsize + 'vmin').html(safe);
        },
        error: function(xhr) {
          retryRemote(shouldRetryAjax(xhr));
        }
      });
    } else if (lastMode !== 'F') {
      $('#current-screen-titel').text(' ');
      $('#current-screen-tekst').html('');
    }
  },

  // ---------- Actions ----------
  doeAktie: function(soort, opdracht, onSuccess) {
    lastUrl = opdracht;
    $.ajax($.extend({
      type: 'POST',
      url: OpenSongHost + opdracht,
      crossDomain: true,
      cache: false,
      dataType: soort,
      success: function(antwoord) {
        $('#host-status2').text(antwoord ? String(antwoord) : '');
        if (typeof onSuccess === 'function') {
          onSuccess(antwoord);
        }
      }
    }, getAjaxAuthOptions()));
  },

  setSectie: function(event) {
    event.preventDefault();
    var $row = $(this).closest('[slide]');
    var slideno = $row.attr('slide');
    if (!slideno) { return; }
    OpenSong.doeAktie('text', 'presentation/slide/' + slideno);
    $('body').pagecontainer('change', '#slide-controller');
  },

  setSlide: function(event) {
    event.preventDefault();
    var $row = $(this).closest('[slide]');
    var slideno = $row.attr('slide');
    if (!slideno) { return; }
    OpenSong.doeAktie('text', 'presentation/slide/' + slideno);
  },

  updateStatus: function(data) {
    if (!data || data === 'OK') {
      return;
    }
    if (updateStatusBusy) {
      pendingStatusData = data;
      return;
    }
    updateStatusBusy = true;

    var xml;
    try {
      var parser = new DOMParser();
      xml = parser.parseFromString(data, 'text/xml');
    } catch (e) {
      updateStatusBusy = false;
      return;
    }

    var currentMode = 'X';
    var $pres = $(xml).find('response').find('presentation');
    if (!$pres.length) {
      updateStatusBusy = false;
      if (pendingStatusData) {
        var nextIgnored = pendingStatusData;
        pendingStatusData = null;
        OpenSong.updateStatus(nextIgnored);
      }
      return;
    }

    if ($pres.attr('running') === '1') {
      $('#host-status').text(i18n.t('setup.net2'));
      var itemNum = $pres.find('slide').attr('itemnumber');
      if (itemNum) {
        currentSlide = itemNum;
      }
      if (Playlist) {
        var foundSec = $(Playlist).find('response').find('slide[identifier="' + currentSlide + '"]').attr('sectie');
        currentSectie = foundSec ? foundSec : 0;
      } else {
        currentSectie = 0;
      }
      currentMode = $pres.find('screen').attr('mode') || 'N';

      if (Playlist) {
        var statusReden = $(Playlist).find('response').attr('reason');
        if (statusReden !== undefined) {
          invoegVersie = 2;
          lastSlide = -1;
          lastSectie = -1;
        }
        var statusNaam = $pres.find('slide').find('name').text() || '';
        var playItemName = $(Playlist).find('response').find('slide[identifier="' + currentSlide + '"]').attr('name') || '';
        if (statusNaam !== '' && playItemName !== '' && statusNaam !== playItemName) {
          lastSlide = -1;
          lastSectie = -1;
        }
      }
    } else {
      $('#host-status').text(i18n.t('setup.net6') + ' (' + i18n.t('setup.net2') + ')');
      currentMode = 'X';
      Playlist = null;
      lastMode = '';
      lastSectie = -1;
      lastSlide = -1;
      currentSectie = -1;
      currentSlide = -1;
      totalSlides = -1;
      loadServiceBusy = false;
      loadControllerBusy = false;

      OpenSong.renderEmptyService();
      if ($('#slide-controller').is(':visible')) {
        $('#controller-titel').text(i18n.t('setup.net6'));
        $('#controller-type-badge').attr('hidden', 'hidden');
        $('#controller-order').empty();
        $('#slides').empty();
      }
      if ($('#remote-screen').is(':visible')) {
        $('#remote-screen').removeClass('is-light');
        $('#current-screen-titel').text(i18n.t('setup.net6'));
        $('#current-screen-tekst').html('');
      }
      if ($('#quick-control').is(':visible')) {
        $('#quick-stage').attr('hidden', 'hidden');
        $('#quick-empty').removeAttr('hidden');
      }
    }

    var modeChange = (currentMode !== lastMode) ? 1 : 0;
    lastMode = currentMode;

    // Update display mode buttons cleanly using unified accent class .is-active
    $('.os-btn-mode').removeClass('is-active');
    var modeText = i18n.t('state.modus');
    switch (currentMode) {
      case 'N':
        $('.status-show').addClass('is-active');
        modeText = i18n.t('state.normal');
        break;
      case 'B':
        $('.status-zwart').addClass('is-active');
        modeText = i18n.t('state.black');
        break;
      case 'F':
        $('.status-freeze').addClass('is-active');
        modeText = i18n.t('state.freeze');
        break;
      case 'H':
        $('.status-theme').addClass('is-active');
        modeText = i18n.t('state.hide');
        break;
    }
    $('#controller-modeC').text(modeText);
    $('#controller-modeS').text(modeText);

    // Enable/disable Insert Song button according to running presentation
    OpenSong.updateInsertButtonState();

    // Update Start/Stop buttons on Search presentation
    if (currentMode !== 'X') {
      $('#set-show').removeClass('os-btn-primary').addClass('os-btn-secondary');
      $('#set-stop1').removeClass('os-btn-secondary').addClass('os-btn-primary');
    } else {
      $('#set-show').removeClass('os-btn-secondary').addClass('os-btn-primary');
      $('#set-stop1').removeClass('os-btn-primary').addClass('os-btn-secondary');
    }

    if (currentMode !== 'X') {
      if (lastSlide == -1 || !Playlist || totalSlides <= 0) {
        OpenSong.loadService();
      } else {
        OpenSong.stopStatusPolling();
        if ($('#service-manager').is(':visible') && lastSlide != currentSlide && currentSlide > 0) {
          OpenSong.showService();
        }
        if ($('#slide-controller').is(':visible')) {
          if (lastSectie == -1 || String(lastSectie) !== String(currentSectie)) {
            OpenSong.loadController();
          } else if (lastSlide != currentSlide && currentSlide > 0) {
            OpenSong.showController();
          }
        }
      }
      if ($('#remote-screen').is(':visible') && (modeChange > 0 || (lastSlide != currentSlide && currentSlide > 0))) {
        OpenSong.showRemoteScreen();
      }
      if ($('#quick-control').is(':visible') && (modeChange > 0 || (lastSlide != currentSlide && currentSlide > 0))) {
        OpenSong.loadQuickControl();
      }
    } else if (connectionState === 'connected') {
      OpenSong.startStatusPolling(2000);
    }

    lastSlide = currentSlide;
    updateStatusBusy = false;
    if (pendingStatusData) {
      var queued = pendingStatusData;
      pendingStatusData = null;
      OpenSong.updateStatus(queued);
    }
  },

  nextItem: function(event) {
    if (event) { event.preventDefault(); }
    OpenSong.doeAktie('text', 'presentation/section/next');
  },

  previousItem: function(event) {
    if (event) { event.preventDefault(); }
    OpenSong.doeAktie('text', 'presentation/section/previous');
  },

  nextSlide: function(event) {
    if (event) { event.preventDefault(); }
    OpenSong.doeAktie('text', 'presentation/slide/next');
  },

  previousSlide: function(event) {
    if (event) { event.preventDefault(); }
    OpenSong.doeAktie('text', 'presentation/slide/previous');
  },

  closeModePopups: function() {
    if ($('#popupModeC').parent().hasClass('ui-popup-active')) {
      $('#popupModeC').popup('close');
    }
    if ($('#popupModeS').parent().hasClass('ui-popup-active')) {
      $('#popupModeS').popup('close');
    }
  },

  blankDisplay: function(event) {
    if (event) { event.preventDefault(); }
    OpenSong.doeAktie('text', 'presentation/screen/toggle_black');
    OpenSong.closeModePopups();
  },

  themeDisplay: function(event) {
    if (event) { event.preventDefault(); }
    OpenSong.doeAktie('text', 'presentation/screen/toggle_hide');
    OpenSong.closeModePopups();
  },

  freezeDisplay: function(event) {
    if (event) { event.preventDefault(); }
    OpenSong.doeAktie('text', 'presentation/screen/toggle_freeze');
    OpenSong.closeModePopups();
  },

  showDisplay: function(event) {
    if (event) { event.preventDefault(); }
    OpenSong.doeAktie('text', 'presentation/screen/normal');
    OpenSong.closeModePopups();
  },

  showAlert: function(event) {
    event.preventDefault();
    var alertMsg = $('#alert-text').val();
    OpenSong.doeAktie('text', 'presentation/screen/alert/message:' + encodeURIComponent(alertMsg));
    $('#alert-status').text(i18n.t('alert.alert') + ': ' + alertMsg);
  },

  cancelAlert: function(event) {
    event.preventDefault();
    OpenSong.doeAktie('text', 'presentation/screen/alert/');
    $('#alert-status').text(i18n.t('alert.noalert'));
  },

  getStatus: function(event) {
    if (event) { event.preventDefault(); }
    lastUrl = 'presentation/status';
    $.ajax({
      type: 'GET',
      url: OpenSongHost + 'presentation/status',
      dataType: 'text',
      timeout: TEXT_FETCH_TIMEOUT,
      success: function(data) {
        OpenSong.updateStatus(data);
      }
    });
  },

  loadRemoteScreen: function() {
    OpenSong.showRemoteScreen();
  },

  showRemoteMenu: function() {
    $('#leftpanel1').panel('open');
  },

  // ---------- Search Presentations ----------
  showPresent: function() {
    if ($('#search-sets option').length <= 0) {
      $('#sets-status').text(i18n.t('search.wait')).show();
      $('#search-sets').empty().append($('<option>').val('').text(i18n.t('setup.choose')));
      $.ajax({
        type: 'GET',
        url: OpenSongHost + 'set/list',
        dataType: 'xml',
        success: function(xmlFolders) {
          $(xmlFolders).find('response').children().each(function() {
            if ($(this).attr('id')) {
              var name = $(this).text();
              $('#search-sets').append($('<option>').val(name).text(name));
            }
          });
          $('#sets-status').hide();
        },
        error: function() {
          $('#sets-status').text(i18n.t('setup.net4')).show();
        }
      });
    }

    var n = getStored('OpenSongDisplay', '2');
    $('input:radio[name="display-"]').prop('checked', false)
      .filter('[value="' + n + '"]').prop('checked', true);

    if (lastMode !== 'X' && lastMode !== '') {
      $('#set-show').removeClass('os-btn-primary').addClass('os-btn-secondary');
      $('#set-stop1').removeClass('os-btn-secondary').addClass('os-btn-primary');
    } else {
      $('#set-show').removeClass('os-btn-secondary').addClass('os-btn-primary');
      $('#set-stop1').removeClass('os-btn-primary').addClass('os-btn-secondary');
    }
  },

  // ---------- Insert Song (supports ( Main ) & ( All )!) ----------
  loadSearch: function() {
    if ($('#search-folders option').length > 0) {
      return;
    }
    $('#song-status').text(i18n.t('search.wait')).show();

    $.ajax({
      type: 'GET',
      url: OpenSongHost + 'song/folders/',
      dataType: 'xml',
      success: function(xmlFolders) {
        var subfolders = [];
        $(xmlFolders).find('response').find('folders').children().each(function() {
          var name = $(this).attr('name');
          if (!name) { return; }
          if (!isAllFolder(name) && !isMainFolder(name)) {
            if ($.inArray(name, subfolders) === -1) {
              subfolders.push(name);
            }
          }
        });
        subfolders.sort(function(a, b) {
          return a.localeCompare(b);
        });
        allSongFolders = subfolders;

        var $sel = $('#search-folders');
        $sel.empty();
        // Always include ( All ) and ( Main ) cleanly at the top
        $sel.append($('<option>').val(FOLDER_ALL).text('( ' + i18n.t('search.folderAll') + ' )'));
        $sel.append($('<option>').val(FOLDER_MAIN).text('( ' + i18n.t('search.folderMain') + ' )'));

        for (var i = 0; i < subfolders.length; i++) {
          $sel.append($('<option>').val(subfolders[i]).text(subfolders[i]));
        }

        // Default to ( All ) so every song is immediately reachable
        $sel.val(FOLDER_ALL);
        OpenSong.doeSearch();
      },
      error: function() {
        $('#song-status').text(i18n.t('search.loadError')).show();
      }
    });
  },

  showSearch: function() {
    if ($('#search-folders option').length <= 0) {
      OpenSong.loadSearch();
    }
    OpenSong.updateInsertButtonState();
  },

  updateInsertButtonState: function() {
    var canInsert = !!(selectedSongItem && lastMode !== 'X' && lastMode !== '');
    $('#song-insert').prop('disabled', !canInsert).toggleClass('is-disabled', !canInsert);
    if (selectedSongItem) {
      $('#selected-song-label').text(selectedSongItem.name);
    } else {
      $('#selected-song-label').text('');
    }
  },

  fetchSongListForFolder: function(folderName, attempt) {
    var retryAttempt = (typeof attempt === 'number') ? attempt : 0;
    var url = folderName === ''
      ? OpenSongHost + 'song/list'
      : OpenSongHost + 'song/list/folder:' + encodeURIComponent(folderName);

    var deferred = $.Deferred();

    function request(curAttempt) {
      $.ajax({
        type: 'GET',
        url: url,
        dataType: 'xml',
        timeout: TEXT_FETCH_TIMEOUT,
        success: function(xmlSongs) {
          var $resp = $(xmlSongs).find('response');
          if (!$resp.length && curAttempt < 2) {
            var delay = SLIDE_RETRY_DELAYS[Math.min(curAttempt, SLIDE_RETRY_DELAYS.length - 1)];
            setTimeout(function() { request(curAttempt + 1); }, delay);
            return;
          }
          var list = [];
          $resp.children().each(function() {
            var name = $(this).attr('name');
            if (name) {
              var entryFolder = $(this).attr('folder');
              var resolvedFolder = (entryFolder !== undefined && !isMainFolder(entryFolder)) ? entryFolder : folderName;
              list.push({
                name: name,
                folder: resolvedFolder,
                displayFolder: resolvedFolder === '' ? i18n.t('search.folderMain') : resolvedFolder
              });
            }
          });
          deferred.resolve(list);
        },
        error: function(xhr) {
          if (shouldRetryAjax(xhr) && curAttempt < 2) {
            var delay = SLIDE_RETRY_DELAYS[Math.min(curAttempt, SLIDE_RETRY_DELAYS.length - 1)];
            setTimeout(function() { request(curAttempt + 1); }, delay);
            return;
          }
          // Resolve with empty array so other folders in ( All ) still succeed
          deferred.resolve([]);
        }
      });
    }

    request(retryAttempt);
    return deferred.promise();
  },

  doeSearch: function() {
    searchRequestToken++;
    var myToken = searchRequestToken;
    selectedSongItem = null;
    OpenSong.updateInsertButtonState();
    $('#song-status').text(i18n.t('search.wait')).show();
    $('#search-results').empty();

    var selectedFolder = $('#search-folders').val() || FOLDER_MAIN;

    if (isAllFolder(selectedFolder)) {
      // Load root folder (Main) + ALL subfolders concurrently
      var promises = [OpenSong.fetchSongListForFolder('')];
      for (var i = 0; i < allSongFolders.length; i++) {
        promises.push(OpenSong.fetchSongListForFolder(allSongFolders[i]));
      }

      $.when.apply($, promises).done(function() {
        if (myToken !== searchRequestToken) { return; }
        var seen = {};
        var combined = [];
        var args = promises.length === 1 ? [arguments[0]] : arguments;
        for (var r = 0; r < args.length; r++) {
          var batch = args[r] || [];
          for (var j = 0; j < batch.length; j++) {
            var key = batch[j].folder + '\u0000' + batch[j].name;
            if (!seen[key]) {
              seen[key] = true;
              combined.push(batch[j]);
            }
          }
        }
        combined.sort(function(a, b) {
          return a.name.localeCompare(b.name) || a.displayFolder.localeCompare(b.displayFolder);
        });
        loadedSongs = combined;
        OpenSong.renderSongList(true);
      });
    } else if (isMainFolder(selectedFolder)) {
      // Only songs in the root folder
      OpenSong.fetchSongListForFolder('').done(function(songs) {
        if (myToken !== searchRequestToken) { return; }
        songs.sort(function(a, b) { return a.name.localeCompare(b.name); });
        loadedSongs = songs;
        OpenSong.renderSongList(false);
      });
    } else {
      OpenSong.fetchSongListForFolder(selectedFolder).done(function(songs) {
        if (myToken !== searchRequestToken) { return; }
        songs.sort(function(a, b) { return a.name.localeCompare(b.name); });
        loadedSongs = songs;
        OpenSong.renderSongList(false);
      });
    }
  },

  renderSongList: function(showFolderBadge) {
    var filter = $.trim($('#song-filter').val() || '').toLowerCase();
    var $ul = $('#search-results');
    $ul.empty();
    var shown = 0;

    for (var i = 0; i < loadedSongs.length; i++) {
      var song = loadedSongs[i];
      if (filter) {
        var hay = (song.name + ' ' + song.displayFolder).toLowerCase();
        if (hay.indexOf(filter) === -1) {
          continue;
        }
      }
      shown++;
      var isSelected = !!(selectedSongItem && selectedSongItem.name === song.name && selectedSongItem.folder === song.folder);
      var $row = $('<a href="#">')
        .addClass('os-song-row')
        .toggleClass('is-active', isSelected)
        .attr('data-song', song.name)
        .attr('data-folder', song.folder);

      $row.append($('<span>').addClass('os-song-name').text(song.name));
      if (showFolderBadge) {
        $row.append($('<span>').addClass('os-folder-badge').text(song.displayFolder));
      }
      $row.on('click', OpenSong.selectSearch);
      $ul.append($('<li>').append($row));
    }

    if (shown === 0) {
      $('#song-status').text(i18n.t('search.noSongs')).show();
    } else {
      var countText = shown === 1
        ? i18n.t('search.songCountOne')
        : i18n.t('search.songCount', { count: shown });
      $('#song-status').text(countText).show();
    }
  },

  selectSearch: function(event) {
    if (event) { event.preventDefault(); }
    var $row = $(this);
    var songName = $row.attr('data-song') || '';
    var folderName = $row.attr('data-folder') || '';

    $('#search-results .os-song-row').removeClass('is-active');
    $row.addClass('is-active');

    selectedSongItem = {
      name: songName,
      folder: folderName,
      displayFolder: folderName === '' ? i18n.t('search.folderMain') : folderName
    };
    OpenSong.updateInsertButtonState();
  },

  insertSong: function(event) {
    if (event) { event.preventDefault(); }
    if (!selectedSongItem) { return; }

    var map = selectedSongItem.folder;
    var displayMap = selectedSongItem.displayFolder;
    var song = selectedSongItem.name;

    $('#songselect').text(displayMap);
    $('#songselect2').text(song);
    $('#set-verse').val('');
    $('#songLyrics').text(i18n.t('search.wait'));
    $('#popupSong').popup('open');

    insertRequestToken++;
    var myToken = insertRequestToken;
    var detailUrl = OpenSongHost + 'song/detail/' + encodeURIComponent(song);
    if (map !== '') {
      detailUrl += '/folder:' + encodeURIComponent(map);
    }

    function loadSongDetail(attempt) {
      $.ajax({
        type: 'GET',
        url: detailUrl,
        dataType: 'xml',
        timeout: TEXT_FETCH_TIMEOUT,
        success: function(xmlSong) {
          if (myToken !== insertRequestToken) { return; }
          var $dezeSong = $(xmlSong).find('response').find('song');
          if (!$dezeSong.length) {
            if (attempt < 2) {
              var delay = SLIDE_RETRY_DELAYS[Math.min(attempt, SLIDE_RETRY_DELAYS.length - 1)];
              setTimeout(function() {
                if (myToken !== insertRequestToken) { return; }
                loadSongDetail(attempt + 1);
              }, delay);
              return;
            }
            $('#songLyrics').text('—');
            return;
          }
          var titel = $dezeSong.find('title').text() || song;
          $('#songselect').text(titel !== song ? (displayMap + ' · ' + song) : displayMap);
          $('#songselect2').text(titel);
          $('#set-verse').val($dezeSong.find('presentation').text() || '');
          $('#songLyrics').text($dezeSong.find('lyrics').text() || '').scrollTop(0);
        },
        error: function(xhr) {
          if (myToken !== insertRequestToken) { return; }
          if (shouldRetryAjax(xhr) && attempt < 2) {
            var delay = SLIDE_RETRY_DELAYS[Math.min(attempt, SLIDE_RETRY_DELAYS.length - 1)];
            setTimeout(function() {
              if (myToken !== insertRequestToken) { return; }
              loadSongDetail(attempt + 1);
            }, delay);
            return;
          }
          $('#songLyrics').text('—');
        }
      });
    }

    loadSongDetail(0);
  },

  insertSongYes: function(event) {
    if (event) { event.preventDefault(); }
    if (!selectedSongItem) { return; }

    var map = selectedSongItem.folder;
    var song = selectedSongItem.name;
    var verses = $.trim($('#set-verse').val() || '');
    if (invoegVersie >= 2) {
      verses = verses.replace(/\s+/g, ',');
    }

    var path = 'presentation/slide/song';
    if (map !== '') {
      path += '/folder:' + encodeURIComponent(map);
    }
    path += '/song:' + encodeURIComponent(song);
    if (verses !== '') {
      path += '/order:' + encodeURIComponent(verses);
    }

    OpenSong.doeAktie('text', path);
    $('#popupSong').popup('close');
    if (invoegVersie === 1) {
      lastSlide = -1;
      lastSectie = -1;
      totalSlides = -1;
      OpenSong.getStatus();
    }
    setTimeout(function() {
      $('body').pagecontainer('change', '#service-manager');
    }, 600);
  },

  // ---------- Start / Stop Presentation ----------
  presentShow: function(event) {
    if (event) { event.preventDefault(); }
    var present = $('#search-sets').val();
    if (!present) { return; }

    if (lastMode === 'X' || lastMode === '') {
      var n = $('input[name="display-"]:checked').val() || '2';
      OpenSong.doeAktie('text', 'set/present/' + encodeURIComponent(present) + '/display:' + n, function() {
        setTimeout(function() { OpenSong.getStatus(); }, 350);
      });
      OpenSong.startStatusPolling(800);
      $('body').pagecontainer('change', '#service-manager');
    } else {
      $('#popupP').popup('open');
    }
  },

  presentStop: function(event) {
    if (event) { event.preventDefault(); }
    OpenSong.doeAktie('text', 'presentation/close');
    if ($('#popupP').parent().hasClass('ui-popup-active')) {
      $('#popupP').popup('close');
      setTimeout(function() {
        lastMode = 'X';
        OpenSong.presentShow();
      }, 2000);
    }
  },

  escapeString: function(string) {
    return string.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }
};

// Initial jQuery Mobile options
$(document).on('mobileinit', function() {
  $.mobile.allowCrossDomainPages = true;
  $.mobile.defaultPageTransition = 'none';
});

// Track current page across reloads & highlight drawer/tabs
$(document).on('pagecontainerchange', function(event, ui) {
  if (ui && ui.toPage && ui.toPage.length) {
    var activePage = ui.toPage[0].id;
    if ($.inArray(activePage, VALID_PAGES) !== -1) {
      localStorage.setItem('OpenSongLastPage', activePage);
      OpenSong.highlightActiveNav(activePage);
    }
  }
});

// Auto-reconnect immediately when browser regains network or tab becomes visible
window.addEventListener('online', function() {
  if (connectionState !== 'connected' && !manualDisconnect) {
    reconnectAttempt = 0;
    OpenSong.connect(false);
  }
});

document.addEventListener('visibilitychange', function() {
  if (!document.hidden) {
    if (connectionState !== 'connected' && !manualDisconnect) {
      reconnectAttempt = 0;
      OpenSong.connect(false);
    } else if (connectionState === 'connected') {
      OpenSong.getStatus();
    }
  }
});

// Service Manager
$(document).on('pageshow', '#service-manager', OpenSong.showService);
$(document).on('click', '#service-next', OpenSong.nextItem);
$(document).on('click', '#service-previous', OpenSong.previousItem);
$(document).on('click', '.js-btn-start-blank', OpenSong.goToStartBlank);
$(document).on('click', '.js-btn-skip-song', OpenSong.skipToNextBlank);

// Slide Controller
$(document).on('pageinit', '#slide-controller', function() {
  $('#slide-controller').on('swipeleft', OpenSong.previousSlide);
  $('#slide-controller').on('swiperight', OpenSong.nextSlide);
});
$(document).on('pagebeforeshow', '#slide-controller', OpenSong.loadController);
$(document).on('click', '#controller-next', OpenSong.nextSlide);
$(document).on('click', '#controller-previous', OpenSong.previousSlide);
$(document).on('click', '#controller2-next', OpenSong.nextSlide);
$(document).on('click', '#controller2-previous', OpenSong.previousSlide);

// Live / Quick Control
$(document).on('pagebeforeshow', '#quick-control', OpenSong.loadQuickControl);
$(document).on('click', '#quick-up', OpenSong.previousSlide);
$(document).on('click', '#quick-down', OpenSong.nextSlide);

// Modern keyboard shortcuts when Live control is active
function flashQuickButton($btn) {
  $btn.addClass('is-pressed');
  setTimeout(function() { $btn.removeClass('is-pressed'); }, 140);
}

$(document).on('keydown', function(e) {
  if (!$('#quick-control').is(':visible')) { return; }
  var tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : '';
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || (e.target && e.target.isContentEditable)) {
    return;
  }
  if (e.altKey || e.ctrlKey || e.metaKey) { return; }

  switch (e.key) {
    case 'ArrowUp':
    case 'PageUp':
      e.preventDefault();
      flashQuickButton($('#quick-up'));
      OpenSong.previousSlide();
      break;
    case 'ArrowDown':
    case 'PageDown':
    case ' ':
      e.preventDefault();
      flashQuickButton($('#quick-down'));
      OpenSong.nextSlide();
      break;
    case 'ArrowLeft':
    case 'Home':
      e.preventDefault();
      flashQuickButton($('#quick-before'));
      OpenSong.goToStartBlank();
      break;
    case 'ArrowRight':
    case 'End':
      e.preventDefault();
      flashQuickButton($('#quick-after'));
      OpenSong.skipToNextBlank();
      break;
  }
});

// Remote screen
$(document).on('pagebeforeshow', '#remote-screen', OpenSong.loadRemoteScreen);
$(document).on('click', '#remote-screen, #remote-main', OpenSong.showRemoteMenu);
$(document).on('swiperight', '#remote-screen', OpenSong.showRemoteMenu);

// Display mode buttons
$(document).on('click', '.js-btn-blank', OpenSong.blankDisplay);
$(document).on('click', '.js-btn-theme', OpenSong.themeDisplay);
$(document).on('click', '.js-btn-freeze', OpenSong.freezeDisplay);
$(document).on('click', '.js-btn-show', OpenSong.showDisplay);

// Reconnect buttons & header status pill
$(document).on('click', '.js-reconnect-btn', OpenSong.forceReconnect);
$(document).on('click', '.js-conn-pill', function(e) {
  e.preventDefault();
  if (connectionState === 'connected') {
    $('body').pagecontainer('change', '#setup');
  } else {
    OpenSong.forceReconnect(e);
  }
});

// Settings
$(document).on('pagebeforeshow', '#setup', OpenSong.showHost);
$(document).on('click', '#set-submit', OpenSong.setHost);
$(document).on('input change', '#screen-size', function() {
  var val = String(normalizeTextSize($(this).val()));
  $('#screen-size-input').val(val);
  localStorage.setItem('OpenSongtekstSize', val);
});
$(document).on('input', '#screen-size-input', function() {
  var raw = $.trim(String($(this).val() || ''));
  if (raw === '') { return; }
  var num = parseFloat(raw.replace(',', '.'));
  if (!isNaN(num) && num >= 1 && num <= 15) {
    var val = String(Math.round(num * 10) / 10);
    $('#screen-size').val(val);
    localStorage.setItem('OpenSongtekstSize', val);
  }
});
$(document).on('change blur', '#screen-size-input', function() {
  var raw = $.trim(String($(this).val() || ''));
  var fallback = getStored('OpenSongtekstSize', '8');
  var val = raw === '' ? String(normalizeTextSize(fallback)) : String(normalizeTextSize(raw));
  $(this).val(val);
  $('#screen-size').val(val);
  localStorage.setItem('OpenSongtekstSize', val);
});
$(document).on('keydown', '#screen-size-input', function(e) {
  if (e.key === 'Enter') {
    e.preventDefault();
    $(this).trigger('blur');
  }
});
$(document).on('change', 'input[name="screensoort-"], input[name="regelaarsoort-"], input[name="display-"]', function() {
  OpenSong.saveDisplaySettings();
});

// Alerts
$(document).on('click', '#alert-submit', OpenSong.showAlert);
$(document).on('click', '#alert-cancel', OpenSong.cancelAlert);

// Presentations
$(document).on('pageshow', '#presentatie', OpenSong.showPresent);
$(document).on('click', '#set-show', OpenSong.presentShow);
$(document).on('click', '#set-stop1, #set-stop2', OpenSong.presentStop);

// Insert Song
$(document).on('pageshow', '#search', OpenSong.showSearch);
$(document).on('click', '#song-insert', OpenSong.insertSong);
$(document).on('click', '#song-insert2', OpenSong.insertSongYes);
$(document).on('change', '#search-folders', OpenSong.doeSearch);
$(document).on('input search', '#song-filter', function() {
  OpenSong.renderSongList(isAllFolder($('#search-folders').val()));
});

// Drawer menu close on link click & save settings on open
$(document).on('panelopen', '#leftpanel1', OpenSong.saveSettings);
$(document).on('click', '#leftpanel1 .os-drawer-link', function() {
  $('#leftpanel1').panel('close');
});

$.ajaxSetup({
  error: function(xhr, txtStatus, errorThrown) {
    if (xhr.status !== 0 && errorThrown) {
      $('#host-status2').text('HTTP ' + xhr.status + ': ' + lastUrl + ' (' + errorThrown + ')');
    }
  },
  cache: true,
  crossDomain: true
});
