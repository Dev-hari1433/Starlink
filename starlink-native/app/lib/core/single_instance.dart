import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

/// Hands the files of a second start, such as from the Explorer menu, to the
/// app that already runs.
class SingleInstance {
  SingleInstance._(this._server, this._token);

  static const _timeout = Duration(seconds: 2);

  final ServerSocket _server;
  final String _token;
  final _paths = StreamController<List<String>>();

  /// Paths from later starts. An empty list only asks for the window.
  Stream<List<String>> get paths => _paths.stream;

  /// Returns `null` when a running app took over [paths].
  static Future<SingleInstance?> claim(
    Directory stateDir,
    List<String> paths,
  ) async {
    await stateDir.create(recursive: true);
    final file = File('${stateDir.path}/instance.json');
    if (await _handOver(file, paths)) return null;
    final random = Random.secure();
    final token = base64Url.encode([
      for (var i = 0; i < 24; i++) random.nextInt(256),
    ]);
    final server = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
    await file.writeAsString(
      jsonEncode({'port': server.port, 'token': token}),
      flush: true,
    );
    final instance = SingleInstance._(server, token);
    server.listen((socket) => unawaited(instance._serve(socket)));
    return instance;
  }

  static Future<bool> _handOver(File file, List<String> paths) async {
    try {
      final running = jsonDecode(await file.readAsString());
      if (running case {'port': final int port, 'token': final String token}) {
        final socket = await Socket.connect(
          InternetAddress.loopbackIPv4,
          port,
          timeout: _timeout,
        );
        try {
          socket.writeln(jsonEncode({'token': token, 'paths': paths}));
          await socket.flush();
          final answer = await utf8.decoder
              .bind(socket)
              .transform(const LineSplitter())
              .first
              .timeout(_timeout);
          return answer == 'ok';
        } finally {
          socket.destroy();
        }
      }
    } on Object {
      // No running app, or an old file from one that crashed.
    }
    return false;
  }

  Future<void> _serve(Socket socket) async {
    try {
      final line = await utf8.decoder
          .bind(socket)
          .transform(const LineSplitter())
          .first
          .timeout(_timeout);
      if (jsonDecode(line)
          case {'token': final String token, 'paths': final List<Object?> paths}
          when token == _token) {
        _paths.add(paths.whereType<String>().toList());
        socket.writeln('ok');
        await socket.flush();
      }
    } on Object {
      // Not one of ours.
    } finally {
      socket.destroy();
    }
  }

  Future<void> close() async {
    await _server.close();
    unawaited(_paths.close());
  }
}
