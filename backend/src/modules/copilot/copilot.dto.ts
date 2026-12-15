import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger'
import { IsString, Length, MaxLength, ValidateIf } from 'class-validator'

export class CopilotMessageInput {
  @ApiProperty({ minLength: 1, maxLength: 1500 })
  @IsString() @Length(1,1500) message!: string
  @ApiPropertyOptional({ minLength: 1, maxLength: 120 })
  @ValidateIf((_,v)=>v!==undefined) @IsString() @Length(1,120) organisation?: string
  @ApiPropertyOptional({ maxLength: 1600 })
  @ValidateIf((_,v)=>v!==undefined) @IsString() @MaxLength(1600) context?: string
}
export class CopilotDecisionInput {
  @ApiProperty({ minLength: 1, maxLength: 16000 })
  @IsString() @Length(1,16000) confirmationToken!: string
}
export class CopilotStatusResponse {
  @ApiProperty({ type: Boolean }) enabled!: boolean
}
export class CopilotReply {
  @ApiProperty({ type: String }) text!: string
  @ApiPropertyOptional({ type: String }) confirmationToken?: string
  @ApiPropertyOptional({ type: [String] }) preview?: string[]
  @ApiPropertyOptional({ type: String }) workspaceSlug?: string
}
