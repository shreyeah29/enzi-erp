import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import { parse } from '../http/validation.js';
import { RequirePermission } from './permissions.decorator.js';
import { AssignIn, DeviceIn, RoleIn, UserIn, UsersService } from './users.service.js';

@Controller('admin')
export class UsersController {
  constructor(@Inject(UsersService) private readonly users: UsersService) {}

  @Get('users')
  @RequirePermission('iam.user.view')
  list() {
    return this.users.listUsers();
  }

  @Post('users')
  @RequirePermission('iam.user.manage')
  create(@Body() b: unknown) {
    return this.users.createUser(parse(UserIn, b));
  }

  @Post('users/:id/status')
  @HttpCode(200)
  @RequirePermission('iam.user.manage')
  status(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.users.setStatus(
      id,
      parse(z.object({ status: z.enum(['active', 'locked', 'deactivated']) }), b).status,
    );
  }

  @Post('users/:id/password')
  @HttpCode(200)
  @RequirePermission('iam.user.manage')
  password(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.users.resetPassword(
      id,
      parse(z.object({ password: z.string().min(12).max(200) }), b).password,
    );
  }

  @Post('users/:id/pin')
  @HttpCode(200)
  @RequirePermission('iam.user.manage')
  pin(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.users.setPin(id, parse(z.object({ pin: z.string() }), b).pin);
  }

  @Post('users/:id/roles')
  @RequirePermission('iam.user.manage')
  assign(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.users.assignRole(id, parse(AssignIn, b));
  }

  @Delete('users/:id/roles/:assignmentId')
  @RequirePermission('iam.user.manage')
  unassign(@Param('id', ParseUUIDPipe) id: string, @Param('assignmentId', ParseUUIDPipe) a: string) {
    return this.users.removeAssignment(id, a);
  }

  @Get('roles')
  @RequirePermission('iam.user.view')
  roles() {
    return this.users.listRoles();
  }

  @Post('roles')
  @RequirePermission('iam.role.manage')
  createRole(@Body() b: unknown) {
    return this.users.createRole(parse(RoleIn, b));
  }

  @Post('roles/:id/permissions')
  @RequirePermission('iam.role.manage')
  addPermission(@Param('id', ParseUUIDPipe) id: string, @Body() b: unknown) {
    return this.users.addRolePermission(id, parse(z.object({ permission: z.string() }), b).permission);
  }

  @Get('permissions')
  @RequirePermission('iam.user.view')
  permissions() {
    return this.users.listPermissions();
  }

  @Get('devices')
  @RequirePermission('iam.device.manage')
  devices(@Query('locationId') l?: string) {
    return this.users.listDevices(l);
  }

  @Post('devices')
  @RequirePermission('iam.device.manage')
  enrol(@Body() b: unknown) {
    return this.users.enrolDevice(parse(DeviceIn, b));
  }

  @Post('devices/:id/revoke')
  @HttpCode(200)
  @RequirePermission('iam.device.manage')
  revoke(@Param('id', ParseUUIDPipe) id: string) {
    return this.users.revokeDevice(id);
  }
}
