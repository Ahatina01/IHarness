#define NOMINMAX
#include <windows.h>
#include <sddl.h>
#include <userenv.h>

#include <algorithm>
#include <array>
#include <cstdio>
#include <cwctype>
#include <filesystem>
#include <fstream>
#include <memory>
#include <stdexcept>
#include <string>
#include <vector>

namespace {
namespace fs = std::filesystem;

struct Handle {
    HANDLE value;
    explicit Handle(HANDLE handle = nullptr) : value(handle) {}
    Handle(const Handle&) = delete;
    Handle& operator=(const Handle&) = delete;
    ~Handle() { close(); }
    void close() {
        if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value);
        value = nullptr;
    }
};

void check(bool success, const char* operation) {
    if (!success) throw std::runtime_error(std::string(operation) + " (" + std::to_string(GetLastError()) + ")");
}

std::wstring profileName(const fs::path& scratch) {
    const auto name = scratch.filename().wstring();
    if (name.size() != 36 || name.substr(0, 4) != L"run-" ||
        name.find_first_not_of(L"0123456789abcdef", 4) != std::wstring::npos)
        throw std::runtime_error("Invalid Studio sandbox directory.");
    return L"OpenCodeStudio.Shell." + name.substr(4);
}

struct Profile {
    std::wstring name;
    PSID sid = nullptr;
    bool retained = false;
    explicit Profile(const fs::path& scratch) : name(profileName(scratch)) {
        const auto result = CreateAppContainerProfile(name.c_str(), L"OpenCode Studio command",
            L"Temporary Studio command", nullptr, 0, &sid);
        if (FAILED(result)) throw std::runtime_error("CreateAppContainerProfile (" + std::to_string(result) + ")");
    }
    ~Profile() {
        FreeSid(sid);
        if (!retained) DeleteAppContainerProfile(name.c_str());
    }
};

void makeWorkspace(const fs::path& workspace, PSID sid, bool writable = true) {
    LPWSTR text = nullptr;
    check(ConvertSidToStringSidW(sid, &text), "ConvertSidToStringSidW");
    const auto access = std::wstring(L"D:P(A;OICI;GA;;;OW)(A;OICI;") +
        (writable ? L"GA;;;" : L"GRGX;;;") + text + L")S:(ML;OICI;NW;;;LW)";
    LocalFree(text);
    PSECURITY_DESCRIPTOR descriptor = nullptr;
    check(ConvertStringSecurityDescriptorToSecurityDescriptorW(access.c_str(), SDDL_REVISION_1, &descriptor, nullptr),
        "Create sandbox permissions");
    SECURITY_ATTRIBUTES security{sizeof security, descriptor, FALSE};
    const auto created = CreateDirectoryW(workspace.c_str(), &security);
    const auto error = GetLastError();
    LocalFree(descriptor);
    SetLastError(error);
    check(created, "Create sandbox workspace");
}

fs::path installedPrograms() {
    std::array<wchar_t, 32768> programFiles{};
    const auto size = GetEnvironmentVariableW(L"ProgramFiles", programFiles.data(), static_cast<DWORD>(programFiles.size()));
    if (size && size < programFiles.size() && fs::path(programFiles.data()).is_absolute())
        return fs::canonical(programFiles.data());
    wchar_t windows[MAX_PATH]{};
    check(GetWindowsDirectoryW(windows, MAX_PATH) < MAX_PATH && windows[0], "Find Windows directory");
    return fs::canonical(fs::path(windows).root_path() / L"Program Files");
}

fs::path extendedPath(const fs::path& path) {
    const auto name = fs::absolute(path).lexically_normal().wstring();
    if (name.starts_with(L"\\\\?\\")) return name;
    if (name.starts_with(L"\\\\")) throw std::runtime_error("Toolchain files must be on a local volume.");
    return L"\\\\?\\" + name;
}

void copyTrustedFile(const fs::path& source, const fs::path& destination) {
    const auto input = extendedPath(source);
    const auto attributes = GetFileAttributesW(input.c_str());
    if (attributes == INVALID_FILE_ATTRIBUTES || attributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT))
        throw std::runtime_error("A required installed toolchain file is missing or linked.");
    fs::copy_file(input, extendedPath(destination));
}

void copyTrustedTree(const fs::path& source, const fs::path& destination) {
    const auto input = extendedPath(source);
    const auto output = extendedPath(destination);
    const auto root = GetFileAttributesW(input.c_str());
    if (root == INVALID_FILE_ATTRIBUTES || !(root & FILE_ATTRIBUTE_DIRECTORY) || root & FILE_ATTRIBUTE_REPARSE_POINT)
        throw std::runtime_error("The selected toolchain root is missing or linked.");
    fs::create_directories(output);
    size_t count = 0;
    uintmax_t bytes = 0;
    for (auto item = fs::recursive_directory_iterator(input); item != fs::recursive_directory_iterator(); ++item) {
        if (++count > 150'000) throw std::runtime_error("Toolchain has more than 150,000 entries.");
        const auto attributes = GetFileAttributesW(item->path().c_str());
        if (attributes == INVALID_FILE_ATTRIBUTES || attributes & FILE_ATTRIBUTE_REPARSE_POINT)
            throw std::runtime_error("The installed toolchain contains a linked or unavailable file.");
        const auto target = output / item->path().lexically_relative(input);
        if (attributes & FILE_ATTRIBUTE_DIRECTORY) fs::create_directory(target);
        else {
            bytes += item->file_size();
            if (bytes > 8ULL * 1024 * 1024 * 1024) throw std::runtime_error("Toolchain exceeds 8 GiB.");
            copyTrustedFile(item->path(), target);
        }
    }
}

fs::path configuredToolchain(const wchar_t* key) {
    std::array<wchar_t, 32768> value{};
    const auto size = GetEnvironmentVariableW(key, value.data(), static_cast<DWORD>(value.size()));
    if (!size) return {};
    const fs::path directory(value.data());
    if (size >= value.size() || !directory.is_absolute() || directory.root_name().wstring().starts_with(L"\\\\"))
        throw std::runtime_error("A configured toolchain requires an absolute local path.");
    const auto actual = fs::canonical(directory);
    if (actual.root_name().wstring().starts_with(L"\\\\"))
        throw std::runtime_error("A configured toolchain must resolve to a local volume.");
    return actual;
}

fs::path installedJava(const fs::path& programs) {
    auto configured = configuredToolchain(L"OPENCODE_STUDIO_JAVA_HOME");
    if (!configured.empty()) {
        if (!fs::is_regular_file(configured / L"bin\\javac.exe"))
            throw std::runtime_error("The configured Java directory does not contain a JDK.");
        return configured;
    }
    const auto vendor = programs / L"Eclipse Adoptium";
    for (const auto& family : {L"jdk-17.", L"jdk-21."}) {
        if (!fs::is_directory(vendor)) break;
        std::vector<fs::path> choices;
        for (const auto& item : fs::directory_iterator(vendor))
            if (item.path().filename().wstring().starts_with(family) && fs::is_regular_file(item.path() / L"bin\\javac.exe"))
                choices.push_back(item.path());
        if (!choices.empty()) return *std::max_element(choices.begin(), choices.end());
    }
    throw std::runtime_error("Install a Windows JDK 17/21 or configure OPENCODE_STUDIO_JAVA_HOME.");
}

fs::path installedPython(const fs::path& programs) {
    auto configured = configuredToolchain(L"OPENCODE_STUDIO_PYTHON_HOME");
    if (!configured.empty()) {
        if (!fs::is_regular_file(configured / L"python.exe") || !fs::is_directory(configured / L"Lib"))
            throw std::runtime_error("The configured Python directory does not contain a CPython installation.");
        return configured;
    }
    const auto local = configuredToolchain(L"LOCALAPPDATA");
    for (const auto& root : {programs, local / L"Programs\\Python"})
        for (const auto version : {L"Python314", L"Python313", L"Python312", L"Python311", L"Python310"}) {
            const auto candidate = root / version;
            if (fs::is_regular_file(candidate / L"python.exe")) return candidate;
        }
    throw std::runtime_error("Install Windows CPython or configure OPENCODE_STUDIO_PYTHON_HOME.");
}

void writePythonCompatibility(const fs::path& tools) {
    const auto helpers = tools / L"python-compat";
    fs::create_directory(helpers);
    std::ofstream script(helpers / L"sitecustomize.py", std::ios::binary);
    script << R"PY(import os

# CPython's Windows mode 0700 installs a new DACL without the AppContainer SID.
# Retain the private command-home DACL for its temporary subdirectories.
_mkdir = os.mkdir
_home = os.path.normcase(os.path.realpath(os.environ["STUDIO_COMMAND_HOME"]))

def _mkdir_with_container_acl(target, mode=0o777, *, dir_fd=None):
    if mode == 0o700 and dir_fd is None:
        parent = os.path.normcase(os.path.realpath(os.path.dirname(os.fsdecode(target))))
        if parent == _home or parent.startswith(_home + os.sep):
            mode = 0o777
    return _mkdir(target, mode, dir_fd=dir_fd)

os.mkdir = _mkdir_with_container_acl
)PY";
    if (!script) throw std::runtime_error("Could not prepare CPython's AppContainer compatibility helper.");
}

void stageAndroid(const fs::path& tools) {
    auto sdk = configuredToolchain(L"OPENCODE_STUDIO_ANDROID_HOME");
    if (sdk.empty()) sdk = configuredToolchain(L"LOCALAPPDATA") / L"Android\\Sdk";
    if (!fs::is_directory(sdk)) return;
    const auto target = tools / L"android";
    fs::create_directory(target);
    for (const auto part : {L"platforms", L"build-tools", L"platform-tools", L"ndk", L"cmake", L"licenses"}) {
        const auto component = sdk / part;
        if (fs::is_directory(component)) copyTrustedTree(component, target / part);
    }
    const auto commandLine = sdk / L"cmdline-tools\\latest";
    if (fs::is_directory(commandLine)) copyTrustedTree(commandLine, target / L"cmdline-tools\\latest");
}

void stageToolchain(const fs::path& scratch, PSID sid, const std::wstring& selection) {
    if (selection == L"none") return;
    const auto list = selection == L"node-git" ? L"node+git" : selection;
    std::vector<std::wstring> selected;
    for (size_t start = 0; start <= list.size();) {
        const auto end = list.find(L'+', start);
        const auto item = list.substr(start, end == std::wstring::npos ? end : end - start);
        if (item != L"node" && item != L"git" && item != L"java" && item != L"python" && item != L"gradle" && item != L"android")
            throw std::runtime_error("Invalid requested toolchain.");
        if (std::find(selected.begin(), selected.end(), item) != selected.end())
            throw std::runtime_error("Duplicate requested toolchain.");
        selected.push_back(item);
        if (end == std::wstring::npos) break;
        start = end + 1;
    }
    const auto includes = [&](const wchar_t* item) {
        return std::find(selected.begin(), selected.end(), item) != selected.end();
    };
    const auto programs = installedPrograms();
    const auto tools = scratch / L"toolchain";
    makeWorkspace(tools, sid, false);
    if (includes(L"node")) {
        const auto node = programs / L"nodejs";
        const auto target = tools / L"node";
        fs::create_directory(target);
        for (const auto filename : {L"node.exe", L"npm.cmd", L"npx.cmd"})
            copyTrustedFile(node / filename, target / filename);
        copyTrustedTree(node / L"node_modules\\npm", target / L"node_modules\\npm");
    }
    if (includes(L"git")) {
        const auto git = programs / L"Git\\mingw64\\bin";
        const auto target = tools / L"git";
        fs::create_directory(target);
        copyTrustedFile(git / L"git.exe", target / L"git.exe");
        for (const auto& item : fs::directory_iterator(git))
            if (item.path().extension() == L".dll") copyTrustedFile(item.path(), target / item.path().filename());
    }
    if (includes(L"java")) copyTrustedTree(installedJava(programs), tools / L"java");
    if (includes(L"python")) {
        copyTrustedTree(installedPython(programs), tools / L"python");
        writePythonCompatibility(tools);
    }
    if (includes(L"gradle")) {
        auto gradle = configuredToolchain(L"OPENCODE_STUDIO_GRADLE_HOME");
        if (gradle.empty() || !fs::is_regular_file(gradle / L"bin\\gradle.bat"))
            throw std::runtime_error("Configure OPENCODE_STUDIO_GRADLE_HOME or use the project's Gradle wrapper.");
        copyTrustedTree(gradle, tools / L"gradle");
    }
    if (includes(L"android")) stageAndroid(tools);
    if (includes(L"java")) {
        std::array<wchar_t, 32768> executable{};
        const auto length = GetModuleFileNameW(nullptr, executable.data(), static_cast<DWORD>(executable.size()));
        check(length && length < executable.size(), "Find Gradle compatibility helper");
        copyTrustedFile(fs::path(executable.data()).parent_path() / L"studio-gradle-compat.jar", tools / L"studio-gradle-compat.jar");
    }
}

bool excluded(std::wstring name) {
    for (auto& c : name) c = static_cast<wchar_t>(std::towlower(c));
    return name == L".git" || name == L".ssh" || name == L".aws" || name == L".codex" ||
        name == L"opencodestudiodata" || name.starts_with(L".env") ||
        name == L".npmrc" || name.ends_with(L".pem") || name.ends_with(L".key") || name.ends_with(L".pfx");
}

void copyWorkspace(const fs::path& source, const fs::path& workspace, const fs::path& scratch) {
    constexpr unsigned maxFiles = 50'000;
    constexpr unsigned long long maxBytes = 768ULL * 1024 * 1024;
    unsigned count = 0;
    unsigned long long copied = 0;
    std::array<char, 65536> buffer{};
    for (auto entry = fs::recursive_directory_iterator(source); entry != fs::recursive_directory_iterator(); ++entry) {
        const auto input = entry->path();
        const auto name = input.filename().wstring();
        const auto flags = GetFileAttributesW(input.c_str());
        check(flags != INVALID_FILE_ATTRIBUTES, "Get source attributes");
        if (excluded(name) || flags & FILE_ATTRIBUTE_REPARSE_POINT || input == scratch.parent_path()) {
            entry.disable_recursion_pending();
            continue;
        }
        if (++count > maxFiles) throw std::runtime_error("Project snapshot exceeds 50,000 entries.");
        const auto destination = workspace / input.lexically_relative(source);
        if (flags & FILE_ATTRIBUTE_DIRECTORY) {
            fs::create_directory(destination);
            continue;
        }
        Handle read(CreateFileW(input.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_SEQUENTIAL_SCAN, nullptr));
        check(read.value != INVALID_HANDLE_VALUE, "Open a project file for staging");
        BY_HANDLE_FILE_INFORMATION info{};
        check(GetFileInformationByHandle(read.value, &info), "Check staged source file");
        if (info.nNumberOfLinks != 1 || info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) continue;
        std::array<wchar_t, 32768> finalPath{};
        const auto length = GetFinalPathNameByHandleW(read.value, finalPath.data(), static_cast<DWORD>(finalPath.size()),
            FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
        const auto expected = L"\\\\?\\" + input.wstring();
        check(length && length < finalPath.size() &&
            CompareStringOrdinal(finalPath.data(), length, expected.c_str(), -1, TRUE) == CSTR_EQUAL,
            "Verify the staged source handle stays in the selected project");
        Handle write(CreateFileW(destination.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr));
        check(write.value != INVALID_HANDLE_VALUE, "Open staged file");
        for (;;) {
            DWORD size = 0;
            check(ReadFile(read.value, buffer.data(), static_cast<DWORD>(buffer.size()), &size, nullptr), "Read staged source");
            if (!size) break;
            copied += size;
            if (copied > maxBytes) throw std::runtime_error("Project snapshot exceeds 768 MiB.");
            DWORD written = 0;
            check(WriteFile(write.value, buffer.data(), size, &written, nullptr) && written == size, "Write staged file");
        }
    }
}

struct Attributes {
    std::vector<char> storage;
    LPPROC_THREAD_ATTRIBUTE_LIST data;
    Attributes() {
        SIZE_T size = 0;
        InitializeProcThreadAttributeList(nullptr, 2, 0, &size);
        storage.resize(size);
        data = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
        check(InitializeProcThreadAttributeList(data, 2, 0, &size), "Initialize process attributes");
    }
    ~Attributes() { DeleteProcThreadAttributeList(data); }
};

std::wstring childEnvironment(const fs::path& home, const std::wstring& windows, const std::wstring& system) {
    std::array<wchar_t, 32768> local{};
    const auto size = GetEnvironmentVariableW(L"LOCALAPPDATA", local.data(), static_cast<DWORD>(local.size()));
    check(size != 0 && size < local.size(), "Read LOCALAPPDATA for AppContainer");
    std::wstring result;
    auto include = [&](const wchar_t* key, const std::wstring& value) {
        result.append(key).append(L"=").append(value).push_back(L'\0');
    };
    const auto tools = home.parent_path() / L"toolchain";
    std::wstring search = system + L";" + system + L"\\WindowsPowerShell\\v1.0";
    for (const auto relative : {L"node", L"git", L"java\\bin", L"python", L"python\\Scripts", L"gradle\\bin",
                                L"android\\platform-tools", L"android\\cmdline-tools\\latest\\bin"}) {
        const auto candidate = tools / relative;
        if (fs::is_directory(candidate)) search += L";" + candidate.wstring();
    }
    if (fs::is_directory(tools / L"android")) {
        include(L"ANDROID_HOME", (tools / L"android").wstring());
        include(L"ANDROID_USER_HOME", (home / L"android").wstring());
    }
    include(L"APPDATA", home.wstring());
    include(L"COMSPEC", system + L"\\cmd.exe");
    include(L"GIT_ALLOW_PROTOCOL", L"https");
    include(L"GIT_CONFIG_GLOBAL", L"NUL");
    include(L"GIT_CONFIG_NOSYSTEM", L"1");
    include(L"GIT_TERMINAL_PROMPT", L"0");
    include(L"GRADLE_USER_HOME", (home / L"gradle").wstring());
    include(L"HOME", home.wstring());
    if (fs::is_directory(tools / L"java")) {
        include(L"JAVA_HOME", (tools / L"java").wstring());
        std::wstring javaOptions = L"-XX:ActiveProcessorCount=2 -XX:+UseSerialGC -XX:-UsePerfData \"-Djava.io.tmpdir=" +
            home.wstring() + L"\" \"-Duser.home=" + home.wstring() + L"\"";
        const auto compatibility = tools / L"studio-gradle-compat.jar";
        if (fs::is_regular_file(compatibility)) javaOptions += L" \"-javaagent:" + compatibility.wstring() + L"\"";
        include(L"JAVA_TOOL_OPTIONS", javaOptions);
    }
    include(L"LOCALAPPDATA", local.data());
    include(L"NODE_OPTIONS", L"--preserve-symlinks --preserve-symlinks-main");
    include(L"NPM_CONFIG_CACHE", (home / L"npm-cache").wstring());
    include(L"NPM_CONFIG_GLOBALCONFIG", (home / L"global-npmrc").wstring());
    include(L"NPM_CONFIG_USERCONFIG", (home / L"user-npmrc").wstring());
    include(L"PATH", search);
    include(L"PATHEXT", L".COM;.EXE;.BAT;.CMD");
    include(L"PIP_CACHE_DIR", (home / L"pip-cache").wstring());
    include(L"PIP_CONFIG_FILE", L"NUL");
    include(L"PYTHONNOUSERSITE", L"1");
    if (fs::is_directory(tools / L"python-compat")) include(L"PYTHONPATH", (tools / L"python-compat").wstring());
    include(L"STUDIO_COMMAND_HOME", home.wstring());
    include(L"STUDIO_PIP_WHEELHOUSE", (home / L"pip-wheelhouse").wstring());
    include(L"SystemRoot", windows);
    include(L"TEMP", home.wstring());
    include(L"TMP", home.wstring());
    include(L"TMPDIR", home.wstring());
    include(L"USERPROFILE", home.wstring());
    return result;
}

int run(const fs::path& home, const fs::path& cwd, const std::wstring& command, DWORD timeout, PSID sid, bool network) {
    wchar_t windows[MAX_PATH]{}, system[MAX_PATH]{};
    check(GetWindowsDirectoryW(windows, MAX_PATH) < MAX_PATH && windows[0], "Find Windows directory");
    check(GetSystemDirectoryW(system, MAX_PATH) < MAX_PATH && system[0], "Find Windows system directory");
    auto environment = childEnvironment(home, windows, system);
    const auto executable = std::wstring(system) + L"\\cmd.exe";
    auto line = L"\"" + executable + L"\" /d /s /c \"" + command + L"\"";

    // The child inherits only the output pipe and a closed input pipe.
    SECURITY_ATTRIBUTES inherit{sizeof inherit, nullptr, TRUE};
    Handle output, relay, input, inputWriter;
    check(CreatePipe(&output.value, &relay.value, &inherit, 0), "Create output pipe");
    check(CreatePipe(&input.value, &inputWriter.value, &inherit, 0), "Create input pipe");
    inputWriter.close();
    std::array<HANDLE, 2> shared{relay.value, input.value};
    PSID internet = nullptr;
    if (network)
        check(ConvertStringSidToSidW(L"S-1-15-3-1", &internet), "Resolve Windows Internet Client capability");
    const std::unique_ptr<void, decltype(&LocalFree)> internetOwner(internet, LocalFree);
    SID_AND_ATTRIBUTES permission{internet, SE_GROUP_ENABLED};
    SECURITY_CAPABILITIES capabilities{sid, network ? &permission : nullptr, network ? 1UL : 0UL, 0};
    Attributes attributes;
    check(UpdateProcThreadAttribute(attributes.data, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
        &capabilities, sizeof capabilities, nullptr, nullptr), "Apply AppContainer capabilities");
    check(UpdateProcThreadAttribute(attributes.data, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
        shared.data(), sizeof shared, nullptr, nullptr), "Constrain child handle inheritance");

    Handle job(CreateJobObjectW(nullptr, nullptr));
    check(job.value != nullptr, "Create Windows job");
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE |
        JOB_OBJECT_LIMIT_ACTIVE_PROCESS | JOB_OBJECT_LIMIT_JOB_MEMORY;
    limits.BasicLimitInformation.ActiveProcessLimit = 16;
    const bool java = fs::is_directory(home.parent_path() / L"toolchain\\java");
    limits.JobMemoryLimit = (java ? 3072ULL : 512ULL) * 1024 * 1024;
    check(SetInformationJobObject(job.value, JobObjectExtendedLimitInformation, &limits, sizeof limits),
        "Apply Windows job limits");

    STARTUPINFOEXW startup{};
    startup.StartupInfo.cb = sizeof startup;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = input.value;
    startup.StartupInfo.hStdOutput = relay.value;
    startup.StartupInfo.hStdError = relay.value;
    startup.lpAttributeList = attributes.data;
    PROCESS_INFORMATION process{};
    check(CreateProcessW(executable.c_str(), line.data(), nullptr, nullptr, TRUE, EXTENDED_STARTUPINFO_PRESENT |
        CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW, environment.data(), cwd.c_str(),
        &startup.StartupInfo, &process), "Start Windows AppContainer command");
    Handle worker(process.hProcess), resume(process.hThread);
    if (!AssignProcessToJobObject(job.value, worker.value)) {
        const auto error = GetLastError();
        TerminateProcess(worker.value, 1);
        SetLastError(error);
        check(false, "Assign suspended command to Windows job");
    }
    relay.close();
    input.close();
    check(ResumeThread(resume.value) != static_cast<DWORD>(-1), "Resume isolated command");
    const auto expires = GetTickCount64() + timeout;
    std::array<char, 8192> bytes{};
    unsigned total = 0;
    for (;;) {
        if (GetTickCount64() >= expires) {
            std::fputs("Studio sandbox command timed out.\n", stderr);
            return 124;
        }
        DWORD available = 0;
        if (!PeekNamedPipe(output.value, nullptr, 0, nullptr, &available, nullptr)) {
            check(GetLastError() == ERROR_BROKEN_PIPE, "Check command output");
        }
        if (available) {
            DWORD received = 0;
            check(ReadFile(output.value, bytes.data(), std::min(available, static_cast<DWORD>(bytes.size())), &received, nullptr),
                "Read command output");
            if ((total += received) > 256 * 1024) {
                std::fputs("Studio sandbox output exceeded 256 KiB.\n", stderr);
                return 125;
            }
            std::fwrite(bytes.data(), 1, received, stdout);
            continue;
        }
        const auto result = WaitForSingleObject(worker.value, 20);
        if (result == WAIT_OBJECT_0) {
            DWORD remaining = 0;
            if (PeekNamedPipe(output.value, nullptr, 0, nullptr, &remaining, nullptr) && remaining) continue;
            DWORD exitCode = 0;
            check(GetExitCodeProcess(worker.value, &exitCode), "Get isolated command result");
            check(TerminateJobObject(job.value, 1), "Stop any surviving command descendants");
            const auto stopDeadline = GetTickCount64() + 2000;
            for (;;) {
                JOBOBJECT_BASIC_ACCOUNTING_INFORMATION usage{};
                check(QueryInformationJobObject(job.value, JobObjectBasicAccountingInformation, &usage, sizeof usage, nullptr),
                    "Check the command process tree is stopped");
                if (usage.ActiveProcesses == 0) break;
                if (GetTickCount64() >= stopDeadline) throw std::runtime_error("Command descendants did not stop.");
                Sleep(10);
            }
            return static_cast<int>(exitCode);
        }
        check(result == WAIT_TIMEOUT, "Await isolated command");
    }
}

DWORD commandTimeout(const wchar_t* value) {
    wchar_t* end = nullptr;
    const auto timeout = std::wcstoul(value, &end, 10);
    if (end == value || *end || !timeout || timeout > 600'000) throw std::runtime_error("Invalid command timeout.");
    return timeout;
}

bool allowsNetwork(const std::wstring& mode) {
    if (mode == L"--offline") return false;
    if (mode == L"--network") return true;
    throw std::runtime_error("Invalid AppContainer network capability.");
}

void validateScratch(const fs::path& scratch) {
    profileName(scratch);
    if (!scratch.is_absolute() || !fs::is_directory(scratch) ||
        GetFileAttributesW(scratch.c_str()) & FILE_ATTRIBUTE_REPARSE_POINT)
        throw std::runtime_error("Invalid sandbox directory.");
}

void stage(const fs::path& scratch, const fs::path& source, PSID sid, bool metadataOnly = false) {
    if (source.has_root_name() && source.root_name().wstring().starts_with(L"\\\\"))
        throw std::runtime_error("Studio sandbox requires a project on a local Windows volume.");
    makeWorkspace(scratch / L"workspace", sid);
    makeWorkspace(scratch / L"command-home", sid);
    if (!metadataOnly) copyWorkspace(source, scratch / L"workspace", scratch);
}

fs::path workingDirectory(const fs::path& workspace, const fs::path& relative) {
    if (relative.is_absolute() || relative.has_root_name())
        throw std::runtime_error("Invalid sandbox working directory.");
    for (const auto& item : relative)
        if (item == L"..") throw std::runtime_error("Working directory must stay inside the project.");
    const auto cwd = workspace / relative;
    if (!fs::is_directory(cwd)) throw std::runtime_error("Working directory is missing from the isolated snapshot.");
    return cwd;
}
}

int wmain(int argc, wchar_t** argv) {
    try {
        if (argc == 3 && std::wstring(argv[1]) == L"--cleanup") {
            const auto result = DeleteAppContainerProfile(profileName(argv[2]).c_str());
            return SUCCEEDED(result) || result == HRESULT_FROM_WIN32(ERROR_NOT_FOUND) ? 0 : 125;
        }
        if (argc == 5 && std::wstring(argv[1]) == L"--prepare") {
            const fs::path scratch = argv[2];
            validateScratch(scratch);
            Profile profile(scratch);
            const bool metadataOnly = std::wstring(argv[4]) == L"git-metadata";
            stage(scratch, fs::canonical(argv[3]), profile.sid, metadataOnly);
            if (!metadataOnly) stageToolchain(scratch, profile.sid, argv[4]);
            profile.retained = true;
            return 0;
        }
        if (argc == 7 && std::wstring(argv[1]) == L"--run") {
            const fs::path scratch = argv[2];
            validateScratch(scratch);
            PSID sid = nullptr;
            const auto result = DeriveAppContainerSidFromAppContainerName(profileName(scratch).c_str(), &sid);
            if (FAILED(result)) throw std::runtime_error("Could not resolve the staged AppContainer profile.");
            const std::unique_ptr<void, decltype(&FreeSid)> owner(sid, FreeSid);
            return run(scratch / L"command-home", workingDirectory(scratch / L"workspace", argv[3]), argv[5],
                commandTimeout(argv[4]), sid, allowsNetwork(argv[6]));
        }
        if (argc != 6 && argc != 7 && argc != 8)
            throw std::runtime_error("Expected scratch directory, origin, working directory, timeout and command.");
        const fs::path scratch = argv[1];
        validateScratch(scratch);
        Profile profile(scratch);
        stage(scratch, fs::canonical(argv[2]), profile.sid);
        if (argc == 8) stageToolchain(scratch, profile.sid, argv[7]);
        return run(scratch / L"command-home", workingDirectory(scratch / L"workspace", argv[3]), argv[5],
            commandTimeout(argv[4]), profile.sid, argc >= 7 && allowsNetwork(argv[6]));
    } catch (const std::exception& error) {
        std::fprintf(stderr, "Studio sandbox could not run: %s\n", error.what());
        return 125;
    }
}
