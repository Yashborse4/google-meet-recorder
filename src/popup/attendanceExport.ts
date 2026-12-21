// src/popup/attendanceExport.ts
// On-demand Excel-compatible CSV attendance exporter from active tab or background/DB fallback.

import { SUPPORTED_MEETING_URL_PATTERNS, isSupportedMeetingUrl, recorderDB } from '../db';
import { sendTabMessageWithTimeout } from '../messaging';
import { formatDownloadFilename, getSettings } from '../settings';
import { btnDownloadAttendance, toast } from './ui';

export function initAttendanceExport(isInFlight: () => boolean): void {
  btnDownloadAttendance?.addEventListener('click', async () => {
    if (!btnDownloadAttendance || isInFlight()) return;
    const origText = btnDownloadAttendance.innerHTML;
    btnDownloadAttendance.disabled = true;
    btnDownloadAttendance.innerHTML = `
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <circle cx="12" cy="12" r="10" stroke-opacity="0.25"/>
        <path d="M12 2a10 10 0 0 1 10 10"/>
      </svg>
      Exporting…
    `;

    try {
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      let targetTab = activeTab?.url && isSupportedMeetingUrl(activeTab.url) ? activeTab : null;

      if (!targetTab) {
        const meetTabs = await chrome.tabs.query({ url: SUPPORTED_MEETING_URL_PATTERNS });
        if (meetTabs.length > 0) targetTab = meetTabs[0];
      }

      let attendanceList: any[] = [];
      let meetingTitle = 'google-meet';

      if (typeof targetTab?.id === 'number') {
        const tabId = targetTab.id;
        const res = await sendTabMessageWithTimeout<any>(tabId, { type: 'GET_ATTENDANCE' }, 1500);
        if (res?.attendance && Array.isArray(res.attendance)) {
          attendanceList = res.attendance;
          if (res.meetingId) meetingTitle = res.meetingId;
        }
      }

      if (attendanceList.length === 0) {
        try {
          const st = await chrome.runtime.sendMessage({ type: 'GET_RECORDING_STATUS' });
          if (Array.isArray(st?.attendance) && st.attendance.length > 0) {
            attendanceList = st.attendance;
            if (st.meetingId) meetingTitle = st.meetingId;
          }
        } catch {}
      }
      if (attendanceList.length === 0) {
        try {
          const sessions = await recorderDB.getOrphanedSessions();
          if (sessions.length > 0 && sessions[0].attendance?.length) {
            attendanceList = sessions[0].attendance;
            meetingTitle = sessions[0].meetingId || meetingTitle;
          }
        } catch {}
      }

      if (attendanceList.length === 0) {
        alert(
          'No participants detected yet.\n\n' +
            'Please join or switch to an active Google Meet call before downloading attendance.'
        );
        return;
      }

      let minFirstSeen = Date.now();
      let maxLastSeen = 0;
      for (const a of attendanceList) {
        if (a.firstSeen && a.firstSeen < minFirstSeen) minFirstSeen = a.firstSeen;
        if (a.lastSeen && a.lastSeen > maxLastSeen) maxLastSeen = a.lastSeen;
      }
      const sessionStart = minFirstSeen <= Date.now() ? minFirstSeen : Date.now();
      const sessionEnd = maxLastSeen >= sessionStart ? maxLastSeen : Date.now();

      const csvContent = recorderDB.generateAttendanceCSV(attendanceList, meetingTitle, sessionStart, sessionEnd);
      const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
      const blobUrl = URL.createObjectURL(blob);
      const settings = await getSettings();
      const sanitizedTitle = meetingTitle.replace(/[/\\?%*:|"<>]/g, '-');
      const filename = formatDownloadFilename(
        `GoogleMeet-Attendance-${sanitizedTitle}-${Date.now()}.csv`,
        settings.downloadSubfolder
      );

      chrome.downloads.download({ url: blobUrl, filename, saveAs: true }, (downloadId) => {
        if (chrome.runtime.lastError) {
          console.error('[popup] Download failed:', chrome.runtime.lastError.message);
          alert(`Failed to download attendance sheet: ${chrome.runtime.lastError.message}`);
        } else {
          toast(`Attendance exported (${attendanceList.length} attendees, id=${downloadId})`);
        }
        setTimeout(() => URL.revokeObjectURL(blobUrl), 10000);
      });
    } catch (e: any) {
      console.error('[popup] Export attendance error:', e);
      alert(`Could not download attendance:\n${e?.message || e}`);
    } finally {
      btnDownloadAttendance.disabled = false;
      btnDownloadAttendance.innerHTML = origText;
    }
  });
}
