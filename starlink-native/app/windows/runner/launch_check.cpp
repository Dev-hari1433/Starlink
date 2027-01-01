#include "launch_check.h"

#include <windows.h>

#include <cwctype>
#include <string>
#include <vector>

namespace {

constexpr wchar_t kAdvice[] =
    L"Install Starlink with Starlink-Setup-x64.exe instead. Or right-click "
    L"the downloaded file, choose \"Extract All\", and start Starlink from "
    L"the new folder.";

std::wstring LowerCase(std::wstring text) {
  for (wchar_t& letter : text) {
    letter = static_cast<wchar_t>(std::towlower(letter));
  }
  return text;
}

// Programs may see C:\Users\LONGNA~1 and C:\Users\LongName for one folder.
std::wstring LongPath(const std::wstring& path) {
  std::wstring result(32768, L'\0');
  const DWORD length = ::GetLongPathNameW(path.c_str(), result.data(),
                                          static_cast<DWORD>(result.size()));
  if (length == 0 || length >= result.size()) {
    return path;
  }
  result.resize(length);
  return result;
}

// The folder of this program, with a backslash at the end.
std::wstring ProgramFolder() {
  std::wstring path(32768, L'\0');
  path.resize(::GetModuleFileNameW(nullptr, path.data(),
                                   static_cast<DWORD>(path.size())));
  return LongPath(path.substr(0, path.rfind(L'\\') + 1));
}

std::wstring TemporaryFolder() {
  wchar_t path[MAX_PATH + 1] = {};
  const DWORD length = ::GetTempPathW(MAX_PATH + 1, path);
  return length > 0 && length <= MAX_PATH ? LongPath(path) : std::wstring();
}

bool StartsWith(const std::wstring& text, const std::wstring& start) {
  return text.compare(0, start.size(), start) == 0;
}

// Archive programs unpack a program they are asked to open, often without the
// files next to it, into a folder that disappears later.
bool IsInsideArchive(const std::wstring& program_folder) {
  const std::wstring folder = LowerCase(program_folder);
  const std::wstring temporary = LowerCase(TemporaryFolder());
  const bool is_temporary =
      !temporary.empty() && StartsWith(folder, temporary);
  size_t start = 0;
  for (size_t end = folder.find(L'\\'); end != std::wstring::npos;
       start = end + 1, end = folder.find(L'\\', start)) {
    const std::wstring name = folder.substr(start, end - start);
    if (StartsWith(name, L"rar$")) {  // WinRAR: Rar$EXa4711.123
      return true;
    }
    if (!is_temporary) {
      continue;
    }
    if (StartsWith(name, L"7zo") || StartsWith(name, L"7ze") ||  // 7-Zip
        StartsWith(name, L"temp1_") ||  // Explorer: Temp1_starlink.zip
        name.find(L".zip") != std::wstring::npos ||
        name.find(L".rar") != std::wstring::npos ||
        name.find(L".7z") != std::wstring::npos) {
      return true;
    }
  }
  return false;
}

// The build writes the names of all files that belong here to data\files.txt.
std::wstring MissingFile(const std::wstring& folder) {
  const std::wstring list = L"data\\files.txt";
  const HANDLE file =
      ::CreateFileW((folder + list).c_str(), GENERIC_READ, FILE_SHARE_READ,
                    nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (file == INVALID_HANDLE_VALUE) {
    return list;
  }
  std::string text(64 * 1024, '\0');
  DWORD length = 0;
  ::ReadFile(file, text.data(), static_cast<DWORD>(text.size()), &length,
             nullptr);
  ::CloseHandle(file);
  std::wstring name;
  for (DWORD i = 0; i < length; ++i) {
    if (text[i] == '\r') {
      continue;
    }
    if (text[i] != '\n') {
      name += static_cast<wchar_t>(text[i]);  // The names are plain ASCII.
      continue;
    }
    if (!name.empty() && ::GetFileAttributesW((folder + name).c_str()) ==
                             INVALID_FILE_ATTRIBUTES) {
      return name;
    }
    name.clear();
  }
  return std::wstring();
}

void Explain(const wchar_t* title, const std::wstring& text) {
  ::MessageBoxW(nullptr, text.c_str(), title,
                MB_OK | MB_ICONWARNING | MB_SETFOREGROUND);
}

}  // namespace

bool CheckLaunch() {
  const std::wstring folder = ProgramFolder();
  if (IsInsideArchive(folder)) {
    Explain(L"Starlink is still inside a compressed file",
            std::wstring(L"Starlink cannot run from inside a compressed file, "
                         L"because Windows deletes that copy later.\n\n") +
                kAdvice);
    return false;
  }
  const std::wstring missing = MissingFile(folder);
  if (!missing.empty()) {
    Explain(L"Files of Starlink are missing",
            L"Starlink needs all files of its folder, but this one is "
            L"missing:\n\n" +
                missing + L"\n\n" + kAdvice);
    return false;
  }
  return true;
}
