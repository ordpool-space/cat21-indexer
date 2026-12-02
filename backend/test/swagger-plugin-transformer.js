// The Nest Swagger plugin as a ts-jest AST transformer: ts-jest loads a
// module with `name`, `version` and `factory`, the plugin exports `before`.
// The options match nest-cli.json (none). `version` is part of ts-jest's
// cache key; raise it when the options change.
const plugin = require('@nestjs/swagger/plugin');

module.exports.name = 'nestjs-swagger-plugin';
module.exports.version = 1;
module.exports.factory = (tsCompiler) => plugin.before({}, tsCompiler.program);
